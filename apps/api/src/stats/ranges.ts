import { z } from '@hono/zod-openapi'

export const RANGE_DAYS = { '7d': 7, '30d': 30, '90d': 90, '1y': 365, all: null } as const
export type Range = keyof typeof RANGE_DAYS
export const range = z.enum(['7d', '30d', '90d', '1y', 'all'])

/** A calendar year (`2019`) or month (`2019-03`). */
export const period = z.string().regex(/^\d{4}(-(0[1-9]|1[0-2]))?$/, 'A year (YYYY) or a month (YYYY-MM)')

/**
 * What a stats query covers: the local days of a range ending today, a calendar year or month, or
 * (for a comparison) any run of days, `[from, to)`.
 */
export type Span = { range: Range } | { period: string } | { days: { from: string; to: string }; bucket?: 'day' | 'week' }

/** What a response says it covers: the query's range or period (nothing for a comparison's days). */
export const echoOf = (span: Span) => ('period' in span ? { period: span.period } : 'range' in span ? { range: span.range } : {})

/** What to compare a span with: the span just before it, or the same days a year earlier. */
export const compare = z.enum(['previous', 'year'])
export type Compare = z.infer<typeof compare>

/** An IANA time zone the runtime understands, e.g. `America/Los_Angeles`. */
export const timeZone = z
  .string()
  .refine((value) => {
    try {
      new Intl.DateTimeFormat('en-CA', { timeZone: value })
      return true
    } catch {
      return false
    }
  }, 'Unknown time zone')

/**
 * The first local day (in `tz`) of a range ending today, or undefined for all time: `7d` is today
 * and the six days before it, as the overview's chart shows it.
 */
export function rangeStartDay(r: Range, now: Date, tz: string): string | undefined {
  const days = RANGE_DAYS[r]
  return days === null ? undefined : addDays(localDay(now, tz), -(days - 1))
}

/** The calendar day (`YYYY-MM-DD`) of `date` in `tz`. */
export function localDay(date: Date, tz: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date)
}

/** Calendar arithmetic on `YYYY-MM-DD` strings (no time zone involved). */
export function addDays(day: string, days: number): string {
  const date = new Date(`${day}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() + days)
  return date.toISOString().slice(0, 10)
}

/** Monday of the week containing `day`, matching Postgres `date_trunc('week', …)`. */
export function weekStart(day: string): string {
  const weekday = (new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7
  return addDays(day, -weekday)
}

/** A period's local days, from its first up to (not including) the day after it: `[from, to)`. */
export function periodDays(value: string): { from: string; to: string } {
  const [year, month] = value.split('-').map(Number) as [number, number | undefined]
  if (month === undefined) return { from: `${year}-01-01`, to: `${year + 1}-01-01` }
  const next = month === 12 ? `${year + 1}-01` : `${year}-${String(month + 1).padStart(2, '0')}`
  return { from: `${value}-01`, to: `${next}-01` }
}

/**
 * A span's local days, `[from, to)`: null `from` for all time, null `to` for a range ending now
 * (its last day is today).
 */
export function spanBounds(span: Span, now: Date, tz: string): { from: string | null; to: string | null } {
  if ('days' in span) return span.days
  if ('period' in span) return periodDays(span.period)
  return { from: rangeStartDay(span.range, now, tz) ?? null, to: null }
}

/** Charts bucket up to about three months by day, longer spans (a year, all time) by week. */
export function spanBucket(span: Span): 'day' | 'week' {
  if ('period' in span) return span.period.length === 4 ? 'week' : 'day'
  if ('days' in span) return span.bucket ?? (dayCount(span.days.from, span.days.to) > 92 ? 'week' : 'day')
  const days = RANGE_DAYS[span.range]
  return days === null || days > 90 ? 'week' : 'day'
}

/** Days from `from` up to (not including) `to`. */
export const dayCount = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000)

/** The same calendar day `years` away; 29 February becomes the 28th in a year without one. */
export function addYears(day: string, years: number): string {
  const [year, month, date] = day.split('-').map(Number) as [number, number, number]
  const last = new Date(Date.UTC(year + years, month, 0)).getUTCDate()
  return `${year + years}-${String(month).padStart(2, '0')}-${String(Math.min(date, last)).padStart(2, '0')}`
}

/**
 * The days to compare a span with: the span just before it (the 30 days before the last 30, the
 * month before, the year before) or the same days a year earlier. A period still going is compared
 * with as many days of the other one as have gone by in it, so a month so far meets the same part of
 * the other month. Null for all time, which has nothing before it.
 */
export function comparedSpan(span: Span, how: Compare, now: Date, tz: string): Extract<Span, { days: unknown }> | null {
  const today = localDay(now, tz)
  const { from, to } = spanBounds(span, now, tz)
  if (from === null) return null
  const end = to === null || to > addDays(today, 1) ? addDays(today, 1) : to
  const length = dayCount(from, end)
  let start: string
  if (how === 'year') start = addYears(from, -1)
  else if ('period' in span) start = span.period.length === 4 ? addYears(from, -1) : previousMonth(from)
  else start = addDays(from, -dayCount(from, to ?? addDays(today, 1)))
  // The other span's own end: a whole month or year before, or just as many days for a range.
  const whole = 'period' in span ? (span.period.length === 4 ? addYears(start, 1) : nextMonth(start)) : addDays(start, length)
  // A period still going: only as far into the other one.
  const stop = to !== null && end < to ? addDays(start, length) : whole
  // Bucketed like the span it's compared with, so the two line up.
  return { days: { from: start, to: stop < whole ? stop : whole }, bucket: spanBucket(span) }
}

/** The first of the month before `day`'s (`day` being a first). */
const previousMonth = (day: string) => {
  const [year, month] = day.split('-').map(Number) as [number, number]
  return month === 1 ? `${year - 1}-12-01` : `${year}-${String(month - 1).padStart(2, '0')}-01`
}
const nextMonth = (day: string) => periodDays(day.slice(0, 7)).to
