import { schema, type Db } from '@replay-crate/db'
import { and, eq, lt, or } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'

const { workerLeases } = schema

/** This process, as a lease holder. */
export const PROCESS_ID = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`

/**
 * Takes or renews the lease `name` for `ttlMs`: true when this holder has it (it was free, had
 * lapsed, or was already ours). One statement, so two processes asking at once can't both win.
 */
export async function holdLease(db: Db, name: string, holder: string, ttlMs: number, now: Date = new Date()): Promise<boolean> {
  const expiresAt = new Date(now.getTime() + ttlMs)
  const held = await db
    .insert(workerLeases)
    .values({ name, holder, expiresAt })
    .onConflictDoUpdate({
      target: workerLeases.name,
      set: { holder, expiresAt },
      setWhere: or(eq(workerLeases.holder, holder), lt(workerLeases.expiresAt, now)),
    })
    .returning({ holder: workerLeases.holder })
  return held.length > 0
}

/** Gives the lease up (on shutdown), so another process needn't wait for it to lapse. */
export async function releaseLease(db: Db, name: string, holder: string): Promise<void> {
  await db.delete(workerLeases).where(and(eq(workerLeases.name, name), eq(workerLeases.holder, holder)))
}


/** A background loop's hold on one lease: `hold()` every round, `release()` once when the loop stops. */
export type LeaseKeeper = {
  /** Whether the last `hold()` got the lease (undefined before the first). */
  readonly holding: boolean | undefined
  /** Takes or renews the lease; false once `release()` has been called. */
  hold(ttlMs: number, now?: Date): Promise<boolean>
  /** Gives the lease up, waiting for a `hold()` under way first, so it can't take the lease back after. Never rejects. */
  release(): Promise<void>
}

export function leaseKeeper(db: Db, name: string, holder: string): LeaseKeeper {
  let holding: boolean | undefined
  let pending: Promise<boolean> | undefined
  let released = false
  return {
    get holding() {
      return holding
    },
    async hold(ttlMs, now) {
      if (released) return false
      pending = holdLease(db, name, holder, ttlMs, now)
      try {
        holding = await pending
      } finally {
        pending = undefined
      }
      return holding && !released
    },
    async release() {
      released = true
      await pending?.catch(() => false)
      if (!holding) return
      holding = false
      await releaseLease(db, name, holder).catch(() => {})
    },
  }
}
