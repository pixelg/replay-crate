import { schema, type Db } from '@replay-crate/db'
import { sql } from 'drizzle-orm'

const { jobs, users } = schema

/**
 * Every kind of job. Spotify's: `track`, `artist`, `episode` (ref `userId:episodeId`), `show` (ref
 * `userId:showId`), `playlist-edit` (ref `userId:playlistId:editId`, see `playlists/edits.ts`). The genre chain (see `genres/jobs.ts`):
 * `genres-lastfm` on Last.fm, then `genres-mb-id` → `genres-mb-search` → `genres-mb` on MusicBrainz.
 */
export type JobKind = 'track' | 'artist' | 'episode' | 'show' | 'playlist-edit' | 'genres-lastfm' | 'genres-mb-id' | 'genres-mb-search' | 'genres-mb'

export type NewJob = {
  kind: JobKind
  ref: string
  /** Whose Spotify access to use; left out for jobs that don't call Spotify. */
  userId?: string | null
}

const CHUNK = 1_000

/**
 * Queues work, due at `now`; asking for the same kind + ref twice is harmless. A job is shared by
 * whoever asks for it (a track's lookup, say), and runs with the first asker's Spotify access: if
 * that user has to reconnect, the next asker takes it over, due now, rather than waiting on them.
 * A dead-lettered job stays dead (and isn't duplicated): whatever asks for it again (a sync, the
 * player watcher) would revive it to fail all over, so only `retryJobs()` brings it back.
 */
export async function enqueue(db: Db, items: NewJob[], now: Date = new Date()): Promise<void> {
  // One row per kind + ref: an upsert can't touch the same row twice in one statement.
  const unique = [...new Map(items.map((item) => [`${item.kind} ${item.ref}`, item])).values()]
  for (let i = 0; i < unique.length; i += CHUNK) {
    const batch = unique.slice(i, i + CHUNK).map((item) => ({ ...item, runAfter: now, createdAt: now }))
    await db
      .insert(jobs)
      .values(batch)
      .onConflictDoUpdate({
        target: [jobs.kind, jobs.ref],
        set: { userId: sql`excluded.user_id`, runAfter: sql`least(${jobs.runAfter}, excluded.run_after)` },
        setWhere: sql`excluded.user_id is not null and excluded.user_id is distinct from ${jobs.userId}
          and exists (select 1 from ${users} u where u.id = ${jobs.userId} and u.needs_reauth)`,
      })
  }
}
