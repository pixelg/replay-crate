import { schema } from '@replay-crate/db'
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

export type DrainResult = { changes: number; indexed: number; removed: number; failed: number; remaining: number }

/** How long a claimed batch is an indexer's; after that it goes back in the outbox (its process died). */
const CLAIM_LEASE = '10 minutes'

type ClaimRow = { id: string; user_id: string | null; kind: string; ref: string; attempts: number }

const idList = (rows: ClaimRow[]) =>
  sql`(${sql.join(
    rows.map((row) => sql`${row.id}`),
    sql`, `,
  )})`

/**
 * One batch from the search outbox into the index. Rows are claimed by moving them to
 * `search_outbox_claims` in one statement, *then* the documents are rebuilt from SQL: a change
 * that lands mid-rebuild inserts a fresh outbox row, so it's never lost. `skip locked` lets two
 * API processes (dev and serve) share the outbox. Done claims are deleted; failed ones go back
 * with a backoff; those of a process that died mid-batch go back when their lease runs out.
 */
export async function drainSearchOutbox(
  deps: Pick<AppDeps, 'db' | 'search' | 'analytics'>,
  { batch = BATCH } = {},
): Promise<DrainResult> {
  const { db, search } = deps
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
  ).rows
  const result: DrainResult = { changes: claimed.length, indexed: 0, removed: 0, failed: 0, remaining: 0 }
  if (!claimed.length) return result

  try {
    const changes: Change[] = claimed.map((row) => ({ userId: row.user_id, kind: row.kind, ref: row.ref }))
    for (const [userId, keys] of await expand(db, changes)) {
      const { docs, gone } = await buildDocs(db, userId, keys)
      for (let i = 0; i < docs.length; i += CHUNK) await search.upsert(docs.slice(i, i + CHUNK))
      if (gone.length) await search.remove(gone)
      await recordPlays(deps, userId, [...keys.play])
      result.indexed += docs.length
      result.removed += gone.length
    }
  } catch (error) {
    result.failed = claimed.length
    // Back in the queue, later each time: 2s, 4s, 8s… up to an hour.
    await db.execute(sql`
      with failed as (
        delete from search_outbox_claims where id in ${idList(claimed)}
        returning user_id, kind, ref, attempts
      )
      insert into search_outbox (user_id, kind, ref, attempts, run_after)
      select user_id, kind, ref, attempts + 1,
        now() + least(interval '2 seconds' * power(2, least(attempts, 12)), interval '${sql.raw(`${MAX_BACKOFF_MS / 1000} seconds`)}')
      from failed
      on conflict do nothing`)
    throw error
  }
  await db.execute(sql`delete from search_outbox_claims where id in ${idList(claimed)}`)
  const [waiting] = (
    (await db.execute(sql`select count(*)::int as n from search_outbox where run_after <= now()`)) as unknown as {
      rows: { n: number }[]
    }
  ).rows
  result.remaining = waiting?.n ?? 0
  return result
}

/** Drains everything that's due now (tests, and the reindex script). */
export async function drainAll(deps: Pick<AppDeps, 'db' | 'search' | 'analytics'>): Promise<DrainResult> {
  const total: DrainResult = { changes: 0, indexed: 0, removed: 0, failed: 0, remaining: 0 }
  for (;;) {
    const result = await drainSearchOutbox(deps)
    total.changes += result.changes
    total.indexed += result.indexed
    total.removed += result.removed
    if (!result.changes || !result.remaining) return total
  }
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
      const result = await drainSearchOutbox(deps)
      if (result.indexed || result.removed) {
        log.info(`[search] ${result.indexed} indexed, ${result.removed} removed, ${result.remaining} waiting`)
      }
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
