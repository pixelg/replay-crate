import type { StatsCompare, StatsRange } from '@replay-crate/api-client'
import { formatMonth } from './months'

export const compareOptions = [
  { value: 'off', label: 'Off' },
  { value: 'previous', label: 'Previous period' },
  { value: 'year', label: 'Same time last year' },
] as const satisfies ReadonlyArray<{ value: StatsCompare | 'off'; label: string }>

export const isStatsCompare = (value: unknown): value is StatsCompare => value === 'previous' || value === 'year'

const RANGE_NAMES: Record<Exclude<StatsRange, 'all'>, string> = { '7d': '7 days', '30d': '30 days', '90d': '3 months', '1y': 'year' }

/**
 * What the compared span is called: "September", "October 2025", "2025" for a calendar month or
 * year; "previous 30 days" or "a year ago" for a rolling range (`capitalize` for a heading).
 */
export function comparedLabel(
  compared: { from: string; until: string },
  { how, range, period }: { how: StatsCompare; range: StatsRange; period?: string },
): string {
  if (period) {
    if (period.length === 4) return compared.from.slice(0, 4)
    const month = compared.from.slice(0, 7)
    return month.slice(0, 4) === period.slice(0, 4) ? formatMonth(month, 'long') : formatMonth(month)
  }
  if (how === 'year') return 'a year ago'
  return range === 'all' ? 'before' : `previous ${RANGE_NAMES[range]}`
}

/** "in September", "in 2025", or "a year ago": the label as it follows a fact. */
export const during = (label: string) => (/^(a year|previous|before)/.test(label) ? label.replace(/^previous/, 'in the previous') : `in ${label}`)

export const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

/** "▲ 18%", "▼ 4%", "— same", or "▲ from none" when there was nothing to compare with. */
export function change(current: number, previous: number): string {
  if (current === previous) return '— same'
  if (previous === 0) return '▲ from none'
  const percent = Math.round(((current - previous) / previous) * 100)
  if (percent === 0) return current > previous ? '▲ <1%' : '▼ <1%'
  return `${percent > 0 ? '▲' : '▼'} ${Math.abs(percent).toLocaleString()}%`
}

/** How an item moved in a ranking: "▲3", "▼2", "–" (same place), or "New" (not played then). */
export function rankMove(rank: number, previousRank: number | null | undefined): string | null {
  if (previousRank === undefined) return null
  if (previousRank === null) return 'New'
  if (previousRank === rank) return '–'
  return previousRank > rank ? `▲${previousRank - rank}` : `▼${rank - previousRank}`
}

/** Spoken form of a move, for screen readers and tooltips; `label` reads after it ("in September", "a year ago"). */
export function rankMoveTitle(rank: number, previousRank: number | null | undefined, label: string): string | null {
  if (previousRank === undefined) return null
  if (previousRank === null) return `New: not played ${label}`
  return previousRank === rank ? `Also #${rank} ${label}` : `#${previousRank} ${label}`
}
