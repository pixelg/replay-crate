import { describe, expect, it } from 'vitest'
import { combine, type StepOp } from './combine.ts'

// A rule here is a list of ids in its order, and its first `size` are what it picks on its own.
type Rule = { ids: string[]; size: number }
const rule = (ids: string, size = ids.length): Rule => ({ ids: [...ids], size })

async function run(first: Rule, steps: Array<{ op: StepOp; rule: Rule }> = [], max = 100) {
  const limits: Array<number | null> = []
  const picked = await combine(
    first,
    steps,
    async (each, limit) => {
      limits.push(limit)
      return (limit === null ? each.ids : each.ids.slice(0, limit)).map((id) => ({ id }))
    },
    (each) => each.size,
    max,
  )
  return { picked: picked.map((item) => `${item.id}${item.step}`).join(' '), limits }
}

describe('combine', () => {
  it('is the first rule alone when there are no steps, asking for just its size', async () => {
    expect(await run(rule('abcdef', 3))).toEqual({ picked: 'a0 b0 c0', limits: [3] })
  })

  it('adds parts after the first, each with its own size, skipping what is already in', async () => {
    expect((await run(rule('abc'), [{ op: 'add', rule: rule('cdef', 2) }])).picked).toBe('a0 b0 c0 d1 e1')
  })

  it('subtracts every match and fills each adding part back up to its size', async () => {
    const result = await run(rule('abcdef', 3), [{ op: 'subtract', rule: rule('bz', 1) }])
    expect(result.picked).toBe('a0 c0 d0')
    // The subtracted rule is read whole; the first asks for enough to make up for what it may lose.
    expect(result.limits).toEqual([null, 5])
  })

  it('keeps only what every `only` step matches, wherever it is in its order', async () => {
    const result = await run(rule('abcdef', 2), [
      { op: 'only', rule: rule('fdb', 1) },
      { op: 'only', rule: rule('dfx', 1) },
    ])
    expect(result.picked).toBe('d0 f0')
    expect(result.limits).toEqual([null, null, null])
  })

  it('applies subtract and only to every adding part, wherever the step sits', async () => {
    const steps = [
      { op: 'add' as const, rule: rule('wxyz', 2) },
      { op: 'subtract' as const, rule: rule('w') },
    ]
    expect((await run(rule('ab'), steps)).picked).toBe('a0 b0 x1 y1')
  })

  it('stops at `max`', async () => {
    expect((await run(rule('abc'), [{ op: 'add', rule: rule('def') }], 4)).picked).toBe('a0 b0 c0 d1')
  })
})
