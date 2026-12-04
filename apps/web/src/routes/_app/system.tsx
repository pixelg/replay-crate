import {
  backgroundStatusQueryOptions,
  failedJobsQueryOptions,
  retryFailedJobs,
  retryParkedSearchChanges,
  type ApiLane,
  type BackgroundStatus,
  type FailedJob,
  type LaneStatus,
} from '@replay-crate/api-client'
import { formatRelative } from '@replay-crate/core'
import { useMutation, useQueryClient, useSuspenseQuery } from '@tanstack/react-query'
import { createFileRoute, Link } from '@tanstack/react-router'
import { CircleCheck, ListOrdered } from 'lucide-react'
import type { ReactNode } from 'react'
import { cn } from 'cn'
import { InlineError } from '@/components/inline-error'
import { PageHeader } from '@/components/page-header'
import { Button } from '@/components/ui/button'
import { api } from '@/lib/api'
import { formatCountdown, useCountdown } from '@/lib/countdown'

export const Route = createFileRoute('/_app/system')({
  loader: ({ context }) =>
    Promise.all([
      context.queryClient.ensureQueryData(backgroundStatusQueryOptions(api)),
      context.queryClient.ensureQueryData(failedJobsQueryOptions(api)),
    ]),
  component: SystemPage,
})

const API_NAMES: Record<ApiLane, string> = { spotify: 'Spotify', lastfm: 'Last.fm', musicbrainz: 'MusicBrainz' }
const LEASE_NAMES: Record<string, string> = {
  jobs: 'Spotify jobs',
  'jobs:lastfm': 'Last.fm jobs',
  'jobs:musicbrainz': 'MusicBrainz jobs',
  sync: 'sync',
  'player-watch': 'player watch',
  'search-check': 'search check',
}

const number = (n: number) => n.toLocaleString()
const time = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
const plural = (n: number, one: string, many = `${one}s`) => `${number(n)} ${n === 1 ? one : many}`

function SystemPage() {
  const { data: status } = useSuspenseQuery(backgroundStatusQueryOptions(api))
  return (
    <>
      <PageHeader title="Background work" description={<Leases leases={status.leases} />} />
      <div className="flex flex-col gap-4">
        <div className="grid gap-4 md:grid-cols-3">
          {status.lanes.map((lane) => (
            <LaneCard key={lane.api} lane={lane} />
          ))}
        </div>
        <FailedJobs />
        <SearchCard search={status.search} />
        <PlaylistMoves playlists={status.playlists} />
      </div>
    </>
  )
}

/** Which background loops this process runs, and which another process does. */
function Leases({ leases }: { leases: BackgroundStatus['leases'] }) {
  if (!leases.length) return <>Nothing is running background work right now.</>
  const named = (list: typeof leases) => list.map((lease) => LEASE_NAMES[lease.name] ?? lease.name).join(', ')
  const mine = leases.filter((lease) => lease.mine)
  const theirs = leases.filter((lease) => !lease.mine)
  const latest = theirs.reduce<string | null>((at, lease) => (!at || lease.expiresAt > at ? lease.expiresAt : at), null)
  return (
    <>
      {mine.length > 0 && <>This server runs {named(mine)}.</>}
      {mine.length > 0 && theirs.length > 0 && ' '}
      {theirs.length > 0 && latest && (
        <>
          Another process runs {named(theirs)} (held until {time(latest)}).
        </>
      )}
    </>
  )
}

function Section({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section aria-label={title} className="rounded-lg border border-border bg-card p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-medium">{title}</h2>
        {action}
      </div>
      <div className="mt-2 text-sm">{children}</div>
    </section>
  )
}

function LaneCard({ lane }: { lane: LaneStatus }) {
  const left = useCountdown(lane.until)
  const badge = !lane.enabled
    ? { text: 'Off', tone: 'bg-muted text-muted-foreground' }
    : lane.state === 'running' || !lane.until || left === 0
      ? { text: 'Running', tone: 'bg-muted text-foreground' }
      : lane.state === 'breaker'
        ? { text: `Breaker open · ${formatCountdown(left)}`, tone: 'bg-destructive/10 text-destructive' }
        : { text: `Paused until ${time(lane.until)}`, tone: 'bg-primary/10 text-primary' }
  return (
    <Section title={API_NAMES[lane.api]} action={<span className={cn('rounded-full px-2 py-0.5 text-xs font-medium', badge.tone)}>{badge.text}</span>}>
      {!lane.enabled ? (
        <p className="text-muted-foreground">Not set up (no API key).</p>
      ) : (
        <ul className="flex flex-col gap-1 text-muted-foreground">
          {lane.api === 'spotify' && (
            <li>
              {number(lane.callsAvailable)} calls ready now · {number(lane.callsPerDay)} a day
            </li>
          )}
          <li>
            {number(lane.waiting)} waiting · {number(lane.due)} due now
            {lane.oldestDue && <> · oldest {formatRelative(new Date(lane.oldestDue))}</>}
          </li>
          {lane.failed > 0 && <li className="text-destructive">{plural(lane.failed, 'failed job')}</li>}
          {lane.failures !== null && lane.failures > 0 && <li>{plural(lane.failures, 'failure')} in a row</li>}
        </ul>
      )}
    </Section>
  )
}

function useRetry(fn: () => Promise<number>) {
  const queryClient = useQueryClient()
  return useMutation({ mutationFn: fn, onSettled: () => queryClient.invalidateQueries({ queryKey: ['system'] }) })
}

function FailedJobs() {
  const { data: jobs } = useSuspenseQuery(failedJobsQueryOptions(api))
  const all = useRetry(() => retryFailedJobs(api, { all: true }))
  return (
    <Section
      title="Failed jobs"
      action={
        jobs.length > 0 && (
          <Button variant="secondary" size="sm" disabled={all.isPending} onClick={() => all.mutate()}>
            Retry all
          </Button>
        )
      }
    >
      {all.error && <InlineError error={all.error} action="Retry" />}
      {jobs.length === 0 ? (
        <p className="flex items-center gap-2 text-muted-foreground">
          <CircleCheck aria-hidden className="size-4" /> No failed jobs.
        </p>
      ) : (
        <ul className="divide-y divide-border">
          {jobs.map((job) => (
            <FailedJobRow key={job.id} job={job} />
          ))}
        </ul>
      )}
    </Section>
  )
}

function FailedJobRow({ job }: { job: FailedJob }) {
  const retry = useRetry(() => retryFailedJobs(api, { ids: [job.id] }))
  return (
    <li className="flex items-center gap-3 py-2">
      <div className="min-w-0 flex-1">
        <p className="truncate font-medium">{job.label}</p>
        <p className="truncate text-xs text-muted-foreground">
          {plural(job.attempts, 'try', 'tries')}
          {job.lastError && <> · {job.lastError}</>}
        </p>
        {retry.error && <InlineError error={retry.error} action="Retry" />}
      </div>
      <Button variant="secondary" size="sm" aria-label={`Retry ${job.label}`} disabled={retry.isPending} onClick={() => retry.mutate()}>
        Retry
      </Button>
    </li>
  )
}

function SearchCard({ search }: { search: BackgroundStatus['search'] }) {
  const retry = useRetry(() => retryParkedSearchChanges(api))
  return (
    <Section title="Search index">
      <ul className="flex flex-col gap-1 text-muted-foreground">
        <li>{search.engine === 'elasticsearch' ? 'Elasticsearch' : 'Postgres'}</li>
        <li>
          {plural(search.waiting, 'change')} waiting
          {search.oldestDue && <> · oldest due {formatRelative(new Date(search.oldestDue))}</>}
        </li>
        <li>{lastCheck(search.lastCheck)}</li>
        {search.parked > 0 && (
          <li className="flex flex-wrap items-center gap-2 text-destructive">
            {plural(search.parked, 'change')} set aside after failing
            <Button variant="secondary" size="sm" disabled={retry.isPending} onClick={() => retry.mutate()}>
              Retry
            </Button>
          </li>
        )}
      </ul>
      {retry.error && <InlineError error={retry.error} action="Retry" />}
    </Section>
  )
}

/** "Checked against Postgres 3 hours ago: everything matched", or what it queued. */
function lastCheck(check: BackgroundStatus['search']['lastCheck']) {
  if (!check) return 'Not checked against Postgres yet: it checks once a day'
  const found = [check.missing > 0 && `${plural(check.missing, 'document')} missing`, check.extra > 0 && `${plural(check.extra, 'document')} left over`].filter(Boolean)
  return `Checked against Postgres ${formatRelative(new Date(check.at))}: ${found.length ? `${found.join(', ')}, queued` : 'everything matched'}`
}

function PlaylistMoves({ playlists }: { playlists: BackgroundStatus['playlists'] }) {
  return (
    <Section title="Playlist moves">
      {playlists.length === 0 ? (
        <p className="flex items-center gap-2 text-muted-foreground">
          <ListOrdered aria-hidden className="size-4" /> Every move is on Spotify.
        </p>
      ) : (
        <ul className="divide-y divide-border">
          {playlists.map((playlist) => (
            <li key={playlist.id} className="py-2">
              <Link to="/playlists/$playlistId" params={{ playlistId: playlist.id }} className="font-medium hover:underline">
                {playlist.name}
              </Link>
              <p className="text-xs text-muted-foreground">
                {playlist.unsent > 0 && <>{plural(playlist.unsent, 'move')} not on Spotify yet</>}
                {playlist.unsent > 0 && playlist.failed > 0 && ' · '}
                {playlist.failed > 0 && (
                  <span className="text-destructive">
                    {plural(playlist.failed, 'move')} refused{playlist.error && <>: {playlist.error}</>}
                  </span>
                )}
              </p>
            </li>
          ))}
        </ul>
      )}
    </Section>
  )
}
