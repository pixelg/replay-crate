export const monthFormat = new Intl.DateTimeFormat(undefined, { month: 'short', year: 'numeric' })

/** "1 play", "12,345 plays". */
export const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/** "about 2 days", "about 5 hours", "about 15 minutes", or null under a minute. */
export function about(ms: number): string | null {
  if (ms < MINUTE) return null
  if (ms < 90 * MINUTE) return `about ${count(Math.max(1, Math.round(ms / MINUTE)), 'minute')}`
  if (ms < 36 * HOUR) return `about ${count(Math.round(ms / HOUR), 'hour')}`
  return `about ${count(Math.round(ms / DAY), 'day')}`
}

const timeFormat = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' })
const dayFormat = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short' })
const dayTimeFormat = new Intl.DateTimeFormat(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })

/** A time today ("6:20 PM"), within the week ("Sat 6:20 PM"), or further off as a day ("Sat, Dec 6"). */
export function when(at: Date, { now = new Date(), day = false }: { now?: Date; day?: boolean } = {}): string {
  const sameDay = at.toDateString() === now.toDateString()
  if (sameDay) return timeFormat.format(at)
  return day || at.getTime() - now.getTime() > 6 * DAY ? dayFormat.format(at) : dayTimeFormat.format(at)
}

export type ImportEta = { lookups: number; finishAt: string; pausedUntil: string | null; perDay: number }

/** "About 2 days left, done around Sat, Dec 6", or how long after a pause; null without an estimate. */
export function describeEta(estimate: ImportEta, now = new Date()): string {
  const finish = new Date(estimate.finishAt)
  const paused = estimate.pausedUntil ? new Date(estimate.pausedUntil) : null
  if (paused && paused > now) {
    const then = about(finish.getTime() - paused.getTime())
    return `Spotify lookups are paused until ${when(paused, { now })}${then ? `, then ${then} more` : ''}`
  }
  const left = finish.getTime() - now.getTime()
  const span = about(left)
  if (!span) return 'Almost done'
  const capital = span[0]!.toUpperCase() + span.slice(1)
  if (left < 90 * MINUTE) return `${capital} left`
  return `${capital} left, done around ${when(finish, { now, day: left >= 36 * HOUR })}`
}
