import { describe, expect, it } from 'vitest'
import { estimateFinish } from './estimate.ts'

const now = new Date('2026-12-04T12:00:00Z')
const budget = { perDay: 2_400, burst: 200 }
const at = (ms: number) => new Date(now.getTime() + ms)
const HOUR = 60 * 60 * 1000

describe('estimateFinish', () => {
  it('makes the calls on hand at the lane pace', () => {
    expect(estimateFinish({ lookups: 10, available: 200, budget, intervalMs: 300, pausedUntil: null, now })).toEqual(at(3_000))
  })

  it('makes the rest as the budget refills', () => {
    // 200 at once, then 2,400 a day is 100 an hour: 300 more take 3 hours.
    expect(estimateFinish({ lookups: 500, available: 200, budget, intervalMs: 300, pausedUntil: null, now })).toEqual(at(60_000 + 3 * HOUR))
    // An empty bucket refills first.
    expect(estimateFinish({ lookups: 100, available: 0, budget, intervalMs: 300, pausedUntil: null, now })).toEqual(at(HOUR))
  })

  it('starts once a pause ends, with what refilled meanwhile', () => {
    // Two hours' pause refills 200 calls, so 100 go at once when it ends.
    expect(estimateFinish({ lookups: 100, available: 0, budget, intervalMs: 300, pausedUntil: at(2 * HOUR), now })).toEqual(at(2 * HOUR + 30_000))
    // A pause already over changes nothing.
    expect(estimateFinish({ lookups: 10, available: 200, budget, intervalMs: 300, pausedUntil: at(-HOUR), now })).toEqual(at(3_000))
  })

  it('never goes faster than the pace, even on a generous budget', () => {
    expect(estimateFinish({ lookups: 1_000, available: 0, budget: { perDay: 10_000_000, burst: 1 }, intervalMs: 300, pausedUntil: null, now })).toEqual(
      at(300_000),
    )
  })
})
