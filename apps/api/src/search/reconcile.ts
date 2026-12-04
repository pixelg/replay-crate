import { ENTITY_TYPES, type EntityType } from '@replay-crate/core'
import { schema, type Db } from '@replay-crate/db'
import { desc } from 'drizzle-orm'
import type { AppDeps } from '../deps.ts'
import { holdLease, PROCESS_ID, releaseLease } from '../jobs/lease.ts'
import { allKeys } from './docs.ts'
import { isElastic } from './engine.ts'

const { searchChecks, searchOutbox, users } = schema
type Logger = Pick<Console, 'info' | 'error'>

export type SearchCheck = {
  /** Documents Postgres has that the index doesn't, per type. */
  missing: Partial<Record<EntityType, number>>
  /** Documents the index has that Postgres no longer does, per type. */
  extra: Partial<Record<EntityType, number>>
}

const total = (counts: Partial<Record<EntityType, number>>) => Object.values(counts).reduce((sum, n) => sum + n, 0)

/**
 * Compares every user's documents, type by type, with what Postgres says the library holds
 * (`allKeys`), and queues each difference in the outbox: a missing document is built, a left-over
 * one comes back from `buildDocs` as gone and is removed. So a change whose outbox row was lost
 * (written straight to the database, a trigger that missed a case, an index restored from a
 * snapshot) is healed within a day. It compares ids, not contents: a document that's there but out
 * of date isn't seen. Records the check in `search_checks`.
 */
export async function reconcileSearch(deps: Pick<AppDeps, 'db' | 'search'>, now: Date = new Date()): Promise<SearchCheck> {
  const { db, search } = deps
  const check: SearchCheck = { missing: {}, extra: {} }
  for (const { id: userId } of await db.select({ id: users.id }).from(users)) {
    const keys = await allKeys(db, userId)
    for (const type of ENTITY_TYPES) {
      const expected = keys[type]
      const held = new Set(await search.listIds(userId, type))
      const missing = [...expected].filter((id) => !held.has(id))
      const extra = [...held].filter((id) => !expected.has(id))
      if (missing.length) check.missing[type] = missing.length
      if (extra.length) check.extra[type] = extra.length
      const refs = [...missing, ...extra]
      for (let i = 0; i < refs.length; i += 1_000) {
        await db
          .insert(searchOutbox)
          .values(refs.slice(i, i + 1_000).map((ref) => ({ userId, kind: type, ref })))
          .onConflictDoNothing()
      }
    }
  }
  await db.insert(searchChecks).values({ checkedAt: now, missing: total(check.missing), extra: total(check.extra) })
  return check
}

/** The latest check, for the Background work page. */
export async function lastSearchCheck(db: Db) {
  const [row] = await db.select().from(searchChecks).orderBy(desc(searchChecks.checkedAt)).limit(1)
  return row ?? null
}

const HOUR = 60 * 60 * 1000
/** How often the search index is checked against Postgres. */
export const CHECK_EVERY_MS = 24 * HOUR

/**
 * Checks the search index once a day while the API runs: soon after start when the last check is
 * a day old (the app isn't always running, so there's no fixed hour), then whenever it's due
 * again. Every process looks; a short lease makes sure only one checks at a time, and the
 * recorded check tells the rest it's done. Skipped while an Elasticsearch rebuild is under way.
 * Returns a function that stops it, resolving once a check under way is done.
 */
export function startSearchReconcile(
  deps: Pick<AppDeps, 'db' | 'search' | 'now'>,
  { firstAfterMs = 5 * 60_000, lookEveryMs = HOUR, log = console }: { firstAfterMs?: number; lookEveryMs?: number; log?: Logger } = {},
): () => Promise<void> {
  const now = deps.now ?? (() => new Date())
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let current: Promise<void> | undefined

  async function look() {
    try {
      const last = await lastSearchCheck(deps.db)
      if (last && now().getTime() - last.checkedAt.getTime() < CHECK_EVERY_MS) return
      if (isElastic(deps.search) && (await deps.search.ensureIndex()).rebuilding) return
      if (!(await holdLease(deps.db, 'search-check', PROCESS_ID, HOUR, now()))) return
      try {
        // Another process may have finished one while this one waited for the lease.
        const latest = await lastSearchCheck(deps.db)
        if (latest && now().getTime() - latest.checkedAt.getTime() < CHECK_EVERY_MS) return
        const check = await reconcileSearch(deps, now())
        const found = [...summarise(check.missing, 'missing'), ...summarise(check.extra, 'left over')]
        log.info(`[search] checked against Postgres: ${found.length ? `${found.join(', ')}; queued` : 'everything matches'}`)
      } finally {
        await releaseLease(deps.db, 'search-check', PROCESS_ID)
      }
    } catch (error) {
      log.error('[search] checking the index against Postgres failed', error)
    }
  }

  function schedule(ms: number) {
    timer = setTimeout(() => {
      current = look().finally(() => {
        current = undefined
        if (!stopped) schedule(lookEveryMs)
      })
    }, ms)
  }
  schedule(firstAfterMs)

  return async () => {
    stopped = true
    clearTimeout(timer)
    await current
  }
}

const summarise = (counts: Partial<Record<EntityType, number>>, what: string) =>
  Object.entries(counts).map(([type, n]) => `${n} ${type}${n === 1 ? '' : 's'} ${what}`)
