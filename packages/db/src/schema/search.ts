import { sql } from 'drizzle-orm'
import { bigint, index, integer, pgTable, primaryKey, smallint, text, timestamp, unique } from 'drizzle-orm/pg-core'

// Search. Postgres stays the source of truth; the search index (Elasticsearch, or `search_docs`
// below when there's no Elasticsearch) is a projection of it, kept in step through an outbox.
// Triggers (migration 0010_search_triggers) record what changed; the API's indexer drains it.

/**
 * What needs re-indexing: one row per changed thing, deduplicated while it waits. `user_id` is
 * null for catalog changes that touch every library holding the thing (a renamed track), which
 * the indexer fans out. `kind` is track, artist, album, playlist, play (ref = played_at, ISO) or
 * context (ref = uri).
 */
export const searchOutbox = pgTable(
  'search_outbox',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    userId: text('user_id'),
    kind: text('kind').notNull(),
    ref: text('ref').notNull(),
    attempts: integer('attempts').notNull().default(0),
    runAfter: timestamp('run_after', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('search_outbox_key').on(t.userId, t.kind, t.ref).nullsNotDistinct(),
    index('search_outbox_due_idx').on(t.runAfter),
  ],
)

/**
 * Outbox rows an indexer has taken and is rebuilding. Claiming moves rows here from
 * `search_outbox` in one statement, so a change landing mid-rebuild still inserts a fresh outbox
 * row, and a process that dies mid-batch leaves its rows here, where the next drain puts them
 * back once `claimed_until` has passed.
 */
export const searchOutboxClaims = pgTable(
  'search_outbox_claims',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    userId: text('user_id'),
    kind: text('kind').notNull(),
    ref: text('ref').notNull(),
    attempts: integer('attempts').notNull(),
    claimedUntil: timestamp('claimed_until', { withTimezone: true }).notNull(),
  },
  (t) => [index('search_outbox_claims_until_idx').on(t.claimedUntil)],
)

/**
 * The Postgres search index: one document per thing in a user's library, denormalised with
 * the user's play counts and ratings for ranking. Used when Elasticsearch isn't configured.
 * `search_text` is the folded (lowercase, unaccented) text that trigram matching runs on.
 */
export const searchDocs = pgTable(
  'search_docs',
  {
    userId: text('user_id').notNull(),
    type: text('type').notNull(),
    id: text('id').notNull(),
    name: text('name').notNull(),
    artists: text('artists').array().notNull().default(sql`'{}'`),
    album: text('album'),
    playlists: text('playlists').array().notNull().default(sql`'{}'`),
    contexts: text('contexts').array().notNull().default(sql`'{}'`),
    /** Its artists' genres (see SearchDoc.genres), for `genre:`. */
    genres: text('genres').array().notNull().default(sql`'{}'`),
    year: smallint('year'),
    playCount: integer('play_count').notNull().default(0),
    rating: smallint('rating'),
    lastPlayedAt: timestamp('last_played_at', { withTimezone: true }),
    playedAt: timestamp('played_at', { withTimezone: true }),
    /** Every time it was played (see SearchDoc.playTimes), for `played:`. */
    playTimes: timestamp('play_times', { withTimezone: true, mode: 'string' }).array().notNull().default(sql`'{}'`),
    imageUrl: text('image_url'),
    trackId: text('track_id'),
    searchText: text('search_text').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.type, t.id] }),
    index('search_docs_text_idx').using('gin', sql`${t.searchText} gin_trgm_ops`),
  ],
)

/**
 * The daily check of the search index against Postgres (`search/reconcile.ts`): one row per check
 * that finished, with what it found missing from the index and left over in it (both queued in
 * the outbox). The latest says when the next is due.
 */
export const searchChecks = pgTable('search_checks', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  checkedAt: timestamp('checked_at', { withTimezone: true }).notNull().defaultNow(),
  missing: integer('missing').notNull(),
  extra: integer('extra').notNull(),
})

export type SearchOutboxRow = typeof searchOutbox.$inferSelect
export type SearchDocRow = typeof searchDocs.$inferSelect
