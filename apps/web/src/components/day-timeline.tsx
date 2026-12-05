import type { ReactNode } from 'react'
import { formatDayLabel } from '@replay-crate/core'
import { cn } from 'cn'

/**
 * History's days on one rail: a line down the left, a node at each day's heading, and the rows
 * indented beside it, so where one day ends and the next begins reads at a glance.
 */
export function DayTimeline({ children }: { children: ReactNode }) {
  return (
    <div className="relative flex flex-col gap-8">
      <div aria-hidden className="absolute inset-y-0 left-1.5 w-px -translate-x-1/2 bg-border" />
      {children}
    </div>
  )
}

/**
 * One day: its heading on the rail, then its rows (an `<ol>`) beside it. `summary` is what the whole
 * day held ("12 plays · 48 min"), which can be more than this page shows.
 */
export function DayGroup({
  day,
  date,
  now,
  summary,
  children,
}: {
  day: string
  date: Date
  now: Date
  summary?: string
  children: ReactNode
}) {
  const label = formatDayLabel(date, now)
  const today = label === 'Today'
  // "Today" and "Thursday" also say which day; an older day's label is already its date.
  const relative = !/\d/.test(label)
  return (
    // `data-day` tells the timeline which month is being read.
    <section aria-labelledby={`day-${day}`} data-day={day}>
      {/* It sticks under the header, and under Now playing when that's there: the page sets
          `--now-playing-height` to its height (0 without it). */}
      <div className="sticky top-[calc(3.5rem+var(--now-playing-height,0px))] z-[1] -mx-4 flex items-center gap-3 bg-background/95 px-4 py-2 backdrop-blur md:-mx-8 md:px-8">
        <span
          aria-hidden
          className={cn('size-3 shrink-0 rounded-full border-2 border-primary', today ? 'bg-primary' : 'bg-background')}
        />
        <h2 id={`day-${day}`} className="text-base font-semibold">
          {label}
        </h2>
        <p className="min-w-0 truncate text-xs text-muted-foreground">
          {relative && (
            <span>
              {date.toLocaleDateString(undefined, {
                month: 'short',
                day: 'numeric',
                ...(date.getFullYear() !== now.getFullYear() && { year: 'numeric' }),
              })}
            </span>
          )}
          {relative && summary && ' · '}
          {summary}
        </p>
      </div>
      <div className="pl-6">{children}</div>
    </section>
  )
}
