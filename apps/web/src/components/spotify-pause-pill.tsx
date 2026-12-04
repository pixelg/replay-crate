import { apiPausesQueryOptions } from '@replay-crate/api-client'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { CirclePause } from 'lucide-react'
import { useEffect } from 'react'
import { cn } from 'cn'
import { api } from '../lib/api.ts'
import { formatCountdown, useCountdown } from '../lib/countdown.ts'

/**
 * The top bar's notice while Spotify has asked background work to wait (a Retry-After, or the
 * job lane's breaker): a live countdown, leading to Background work. Asks about pauses once a
 * minute, and again when the countdown runs out.
 */
export function SpotifyPausePill({ className }: { className?: string }) {
  const queryClient = useQueryClient()
  const { data: pauses } = useQuery(apiPausesQueryOptions(api))
  const until = pauses?.find((pause) => pause.api === 'spotify')?.until
  const left = useCountdown(until)
  const over = Boolean(until) && left === 0

  useEffect(() => {
    if (over) void queryClient.invalidateQueries({ queryKey: ['system'] })
  }, [over, queryClient])

  if (!until || over) return null
  const countdown = formatCountdown(left)
  return (
    <Link
      to="/system"
      aria-label={`Spotify paused, ${countdown} left: background work`}
      className={cn(
        'inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border border-border bg-muted px-2.5 text-xs font-medium tabular-nums text-muted-foreground hover:text-foreground',
        className,
      )}
    >
      <CirclePause aria-hidden className="size-4 text-primary" />
      {/* Phones keep just the countdown. */}
      <span className="hidden sm:inline">Spotify paused ·</span>
      <span>{countdown}</span>
    </Link>
  )
}
