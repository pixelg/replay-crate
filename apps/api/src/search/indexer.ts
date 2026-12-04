import { schema, type Db } from '@replay-crate/db'
import { sql } from 'drizzle-orm'
import type { AppDeps } from '../deps.ts'
import type { EntityType } from '@replay-crate/core'
import { playEvents } from './analytics.ts'
import { allKeys, buildDocs, expand, type Change, emptyKeys } from './docs.ts'

type Logger = Pick<Console, 'info' | 'error'>

/** Outbox rows handled per batch. */
const BATCH = 500
/** Documents sent to the index per request. */
const CHUNK = 500
const MAX_BACKOFF_MS = 60 * 60_000
/**
 * A change that has failed this many times on its own (while others went through, so it isn't
 * the index being down) is parked for `PARKED` instead of retried every hour forever: one
 * document the index rejects shouldn't keep costing a request a round. About 2½ hours of tries.
 */
const PARK_AFTER = 12
const PARKED = '7 days'

export type DrainResult = {
  changes: number
  indexed: number
  removed: number
  /** Changes that failed this time and wait in the outbox, with a backoff. */
  failed: number
  /** Of those, how many failed on their own too often and are parked for a week. */
  parked: number
  /** What the last failure threw, for the log. */
  error?: unknown
  remaining: number
}

/** How long a claimed batch is an indexer's; after that it goes back in the outbox (its process died). */
const CLAIM_LEASE = '10 minutes'

type ClaimRow = { id: string; user_id: string | null; kind: string; ref: string; attempts: number }

const idList = (rows: ClaimRow[]) =>
  sql`(${sql.join(
    rows.map((row) => sql`${row.id}`),
    sql`, `,
  )})`

/** Rebuilds and writes the documents some outbox rows name; the plays among them, by user, for analytics. */
async function indexRows(deps: Pick<AppDeps, 'db' | 'search'>, rows: ClaimRow[]) {
  const { db, search } = deps
  const counts = { indexed: 0, removed: 0, plays: new Map<string, string[]>() }
  const changes: Change[] = rows.map((row) => ({ userId: row.user_id, kind: row.kind, ref: row.ref }))
  for (const [userId, keys] of await expand(db, changes)) {
    const { docs, gone } = await buildDocs(db, userId, keys)
    for (let i = 0; i < docs.length; i += CHUNK) await search.upsert(docs.slice(i, i + CHUNK))
    if (gone.length) await search.remove(gone)
    if (keys.play.size) counts.plays.set(userId, [...keys.play])
    counts.indexed += docs.length
    counts.removed += gone.length
  }
  return counts
}

/** How a batch went, piece by piece. */
type Pieces = {
  done: ClaimRow[]
  failed: ClaimRow[]
  /** Failed rows tried on their own: the row's own fault, if others went through. */
  alone: Set<ClaimRow>
  /** Failed tries so far, and how many to allow. */
  tries: number
  budget: number
  error: unknown
  indexed: number
  removed: number
  /** Plays among what's written, by user, for analytics. */
  plays: Map<string, Set<string>>
}

/**
 * Indexes `rows`, and when that fails, each half on its own, down to single rows: a document the
 * index rejects holds back only the change that names it. Splitting stops after `budget` failed
 * tries (the index is down, not one document, or too many to single out in one round), and the
 * rest fail untried, to be retried soon.
 */
async function indexInPieces(
  deps: Pick<AppDeps, 'db' | 'search'>,
  rows: ClaimRow[],
  state: Pieces,
): Promise<void> {
  if (state.tries >= state.budget) {
    state.failed.push(...rows)
    return
  }
  try {
    const counts = await indexRows(deps, rows)
    state.done.push(...rows)
    state.indexed += counts.indexed
    state.removed += counts.removed
    for (const [userId, ids] of counts.plays) state.plays.set(userId, new Set([...(state.plays.get(userId) ?? []), ...ids]))
  } catch (error) {
    state.tries++
    state.error = error
    if (rows.length === 1) {
      state.failed.push(rows[0]!)
      state.alone.add(rows[0]!)
      return
    }
    const half = Math.ceil(rows.length / 2)
    await indexInPieces(deps, rows.slice(0, half), state)
    await indexInPieces(deps, rows.slice(half), state)
  }
}

/**
 * One batch from the search outbox into the index. Rows are claimed by moving them to
 * `search_outbox_claims` in one statement, *then* the documents are rebuilt from SQL: a change
 * that lands mid-rebuild inserts a fresh outbox row, so it's never lost. `skip locked` lets two
 * API processes (dev and serve) share the outbox. Done claims are deleted; failed ones go back
 * with a backoff (see `indexInPieces` for how a failure is narrowed down, and `PARK_AFTER`);
 * those of a process that died mid-batch go back when their lease runs out. Play events for
 * analytics go out once the search work is written, and their failure never puts it back.
 */
export async function drainSearchOutbox(
  deps: Pick<AppDeps, 'db' | 'search' | 'analytics'>,
  { batch = BATCH, log = console }: { batch?: number; log?: Logger } = {},
): Promise<DrainResult> {
  const { db } = deps
  await db.execute(sql`
    with expired as (
      delete from search_outbox_claims where claimed_until < now()
      returning user_id, kind, ref, attempts
    )
    insert into search_outbox (user_id, kind, ref, attempts)
    select user_id, kind, ref, attempts from expired
    on conflict do nothing`)
  const claimed = (
    (await db.execute(sql`
      with taken as (
        delete from search_outbox where id in (
          select id from search_outbox where run_after <= now() order by id limit ${batch} for update skip locked
        )
        returning user_id, kind, ref, attempts
      )
      insert into search_outbox_claims (user_id, kind, ref, attempts, claimed_until)
      select user_id, kind, ref, attempts, now() + interval '${sql.raw(CLAIM_LEASE)}' from taken
      returning id::text as id, user_id, kind, ref, attempts`)) as unknown as { rows: ClaimRow[] }
  ).rows.toSorted((a, b) => Number(a.id) - Number(b.id))
  const result: DrainResult = { changes: claimed.length, indexed: 0, removed: 0, failed: 0, parked: 0, remaining: 0 }
  if (!claimed.length) return result

  // Enough failed tries to single out a couple of bad rows in a full batch (each takes about
  // log2(n)), few enough that an index that's down costs a handful of requests, not one per row.
  const state: Pieces = {
    done: [],
    failed: [],
    alone: new Set(),
    tries: 0,
    budget: 2 * Math.ceil(Math.log2(claimed.length + 1)) + 2,
    error: undefined,
    indexed: 0,
    removed: 0,
    plays: new Map(),
  }
  await indexInPieces(deps, claimed, state)
  result.indexed = state.indexed
  result.removed = state.removed

  if (state.done.length) await db.execute(sql`delete from search_outbox_claims where id in ${idList(state.done)}`)
  if (state.failed.length) {
    // Only a row that failed alone while others went through is the row's own fault.
    const parked = state.done.length ? state.failed.filter((row) => state.alone.has(row) && row.attempts + 1 >= PARK_AFTER) : []
    result.failed = state.failed.length
    result.parked = parked.length
    result.error = state.error
    const park = parked.length ? sql`id in ${idList(parked)}` : sql`false`
    // Back in the queue, later each time: 2s, 4s, 8s… up to an hour; parked ones for a week.
    await db.execute(sql`
      with failed as (
        delete from search_outbox_claims where id in ${idList(state.failed)}
        returning user_id, kind, ref, attempts, ${park} as parked
      )
      insert into search_outbox (user_id, kind, ref, attempts, run_after)
      select user_id, kind, ref, attempts + 1,
        now() + case when parked then interval '${sql.raw(PARKED)}'
          else least(interval '2 seconds' * power(2, least(attempts, 12)), interval '${sql.raw(`${MAX_BACKOFF_MS / 1000} seconds`)}') end
      from failed
      on conflict do nothing`)
  }

  for (const [userId, ids] of state.plays) {
    try {
      await recordPlays(deps, userId, [...ids])
    } catch (error) {
      // Analytics is a side show: the search documents are written, so nothing goes back.
      log.error(`[search] play analytics failed for ${ids.size} plays`, error)
    }
  }

  const [waiting] = (
    (await db.execute(sql`select count(*)::int as n from search_outbox where run_after <= now()`)) as unknown as {
      rows: { n: number }[]
    }
  ).rows
  result.remaining = waiting?.n ?? 0
  return result
}

/**
 * Drains everything that's due now (tests, and the reindex script). Throws the last failure once
 * the rest is done, if anything failed.
 */
export async function drainAll(deps: Pick<AppDeps, 'db' | 'search' | 'analytics'>): Promise<DrainResult> {
  const total: DrainResult = { changes: 0, indexed: 0, removed: 0, failed: 0, parked: 0, remaining: 0 }
  for (;;) {
    const result = await drainSearchOutbox(deps)
    total.changes += result.changes
    total.indexed += result.indexed
    total.removed += result.removed
    total.failed += result.failed
    total.parked += result.parked
    total.error = result.error ?? total.error
    if (!result.changes || !result.remaining) break
  }
  if (total.failed) throw total.error
  return total
}

/** Queues every document in each user's library (or one user's) for rebuilding. */
export async function enqueueEverything(deps: Pick<AppDeps, 'db'>, userId?: string): Promise<number> {
  const { db } = deps
  const users = userId ? [userId] : (await db.select({ id: schema.users.id }).from(schema.users)).map((user) => user.id)
  let queued = 0
  for (const user of users) {
    const keys = await allKeys(db, user)
    const values = Object.entries(keys).flatMap(([kind, ids]) => [...ids].map((ref) => ({ userId: user, kind, ref })))
    for (let i = 0; i < values.length; i += 1_000) {
      await db.insert(schema.searchOutbox).values(values.slice(i, i + 1_000)).onConflictDoNothing()
    }
    queued += values.length
  }
  return queued
}

/**
 * Keeps the search index in step while the API runs: batches back to back while there's a
 * backlog (an import queues a document per play), a short poll otherwise, so a sync shows up in
 * search within seconds. Returns a function that stops it, resolving once a batch under way is
 * written (the outbox rows it claimed are already gone, so a batch cut short loses them).
 */
export function startSearchIndexer(
  deps: Pick<AppDeps, 'db' | 'search' | 'analytics'>,
  { idleMs = 3_000, busyPauseMs = 100, log = console }: { idleMs?: number; busyPauseMs?: number; log?: Logger } = {},
): () => Promise<void> {
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let current: Promise<void> | undefined

  function loop() {
    current = round().finally(() => {
      current = undefined
    })
  }

  async function round() {
    let wait = idleMs
    try {
      const result = await drainSearchOutbox(deps, { log })
      if (result.indexed || result.removed) {
        log.info(`[search] ${result.indexed} indexed, ${result.removed} removed, ${result.remaining} waiting`)
      }
      if (result.parked) {
        log.error(`[search] gave up on ${result.parked} changes after ${PARK_AFTER} tries; trying again in ${PARKED}`, result.error)
      }
      if (result.failed > result.parked) log.error(`[search] ${result.failed - result.parked} changes failed; retrying later`, result.error)
      if (result.remaining > 0) wait = busyPauseMs
    } catch (error) {
      log.error('[search] indexing failed', error)
    }
    if (!stopped) timer = setTimeout(loop, wait)
  }

  timer = setTimeout(loop, busyPauseMs)
  return async () => {
    stopped = true
    clearTimeout(timer)
    await current
  }
}

/**
 * Builds every document straight from SQL and writes it to the index, no outbox involved: how a
 * fresh Elasticsearch index is filled during a rebuild. Returns how many were written.
 */
export async function buildEverything(
  deps: Pick<AppDeps, 'db' | 'search' | 'analytics'>,
  { log }: { log?: (message: string) => void } = {},
): Promise<number> {
  const { db, search } = deps
  const users = (await db.select({ id: schema.users.id }).from(schema.users)).map((user) => user.id)
  let written = 0
  for (const userId of users) {
    const keys = await allKeys(db, userId)
    for (const type of Object.keys(keys) as EntityType[]) {
      const ids = [...keys[type]]
      for (let i = 0; i < ids.length; i += CHUNK) {
        const batch = emptyKeys()
        batch[type] = new Set(ids.slice(i, i + CHUNK))
        const { docs } = await buildDocs(db, userId, batch)
        await search.upsert(docs)
        if (type === 'play') await recordPlays(deps, userId, [...batch.play])
        written += docs.length
      }
      log?.(`${userId}: ${keys[type].size} ${type} documents`)
    }
  }
  return written
}

/** Play events for Kibana, when there's somewhere to send them: current plays, and deleted ones gone. */
async function recordPlays(deps: Pick<AppDeps, 'db' | 'analytics'>, userId: string, ids: string[]) {
  if (!deps.analytics || !ids.length) return
  const events = await playEvents(deps.db, userId, ids)
  const found = new Set(events.map((event) => event.playId))
  await deps.analytics.recordPlays(
    events,
    ids.filter((id) => !found.has(id)).map((playId) => ({ userId, playId })),
  )
}

/** A parked change: failed `PARK_AFTER` times and set aside further out than any backoff goes. */
const isParked = sql`attempts >= ${PARK_AFTER} and run_after > now() + interval '${sql.raw(`${MAX_BACKOFF_MS / 1000} seconds`)}'`

/** The outbox for the Background work page: changes waiting (parked ones apart), the oldest due, and parked ones. */
export async function outboxStatus(db: Db): Promise<{ waiting: number; oldestDue: Date | null; parked: number }> {
  const [row] = (
    (await db.execute(sql`
      select count(*) filter (where not (${isParked}))::int as waiting,
        min(run_after) filter (where run_after <= now()) as oldest_due,
        count(*) filter (where ${isParked})::int as parked
      from search_outbox`)) as unknown as { rows: Array<{ waiting: number; oldest_due: string | Date | null; parked: number }> }
  ).rows
  return {
    waiting: Number(row?.waiting ?? 0),
    oldestDue: row?.oldest_due ? new Date(row.oldest_due) : null,
    parked: Number(row?.parked ?? 0),
  }
}

/** Brings parked changes back: due now, their tries counted afresh. Returns how many. */
export async function retryParked(db: Db): Promise<number> {
  const result = (await db.execute(sql`update search_outbox set run_after = now(), attempts = 0 where ${isParked} returning id`)) as unknown as {
    rows: unknown[]
  }
  return result.rows.length
}
