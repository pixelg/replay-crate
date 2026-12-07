import { z } from '@hono/zod-openapi'

/**
 * How a further step of a new playlist changes what the steps before it picked:
 * `add` appends its own picks, `subtract` leaves out everything it matches, `only` keeps just what it also matches.
 */
export const stepOp = z.enum(['add', 'subtract', 'only']).openapi({
  description:
    '`add` appends the rule\'s picks (its own `limit`), `subtract` leaves out every item it matches, `only` keeps just the items it also matches. `subtract` and `only` apply to the whole playlist and ignore their `limit`.',
})
export type StepOp = z.infer<typeof stepOp>

/** Further steps a playlist may have after its first rule. */
export const MAX_STEPS = 5

/** A step's sign in a suggested name: "Top 50 + Rated 4 stars and up − Recently played". */
export const opSigns: Record<StepOp, string> = { add: '+', subtract: '−', only: '&' }

/** The longest suggested name, the longest a playlist's name may be. */
const NAME_MAX = 100
export const clampName = (name: string) => (name.length <= NAME_MAX ? name : `${name.slice(0, NAME_MAX - 1).trimEnd()}…`)

/**
 * Combines a first rule with further steps, as `stepOp` describes. `pick(rule, limit)` gives a rule's items in its
 * own order (all of them when `limit` is null). Each part that adds (the first rule and every `add` step) fills up to
 * its own `limitOf` with items no earlier part took and every `subtract`/`only` step allows, so leaving tracks out
 * doesn't shorten the playlist while enough others match. Returns the items with the index of the part (0 = the
 * first rule, then the step's 1-based index) that brought each in, at most `max` of them.
 */
export async function combine<R, T extends { id: string }>(
  first: R,
  steps: ReadonlyArray<{ op: StepOp; rule: R }>,
  pick: (rule: R, limit: number | null) => Promise<T[]>,
  limitOf: (rule: R) => number,
  max: number,
): Promise<Array<T & { step: number }>> {
  const excluded = new Set<string>()
  const only: Array<Set<string>> = []
  for (const step of steps) {
    if (step.op === 'add') continue
    const ids = (await pick(step.rule, null)).map((item) => item.id)
    if (step.op === 'subtract') for (const id of ids) excluded.add(id)
    else only.push(new Set(ids))
  }

  const parts = [{ rule: first, step: 0 }, ...steps.flatMap((step, index) => (step.op === 'add' ? [{ rule: step.rule, step: index + 1 }] : []))]
  const taken = new Set<string>()
  const picked: Array<T & { step: number }> = []
  for (const part of parts) {
    const want = limitOf(part.rule)
    // Enough to fill `want` after the left-out and the already taken, unless an `only` step could reject any number.
    const limit = only.length ? null : want + excluded.size + taken.size
    let added = 0
    for (const item of await pick(part.rule, limit)) {
      if (added === want || picked.length === max) break
      if (taken.has(item.id) || excluded.has(item.id) || !only.every((set) => set.has(item.id))) continue
      taken.add(item.id)
      picked.push({ ...item, step: part.step })
      added++
    }
  }
  return picked
}
