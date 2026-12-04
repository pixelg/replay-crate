import {
  listensTimelineQueryOptions,
  podcastStatsOverviewQueryOptions,
  podcastStatsTopQueryOptions,
  spotifyTopQueryOptions,
  statsGenresQueryOptions,
  statsOverviewQueryOptions,
  statsTopQueryOptions,
  timelineQueryOptions,
  type StatsCompare,
  type StatsRange,
  type StatsScope as Scope,
} from '@replay-crate/api-client'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { createFileRoute } from '@tanstack/react-router'
import { useState } from 'react'
import { InlineError } from '@/components/inline-error'
import { PageHeader } from '@/components/page-header'
import { GenresOverTime, ListeningOverTime, PodcastListeningOverTime } from '@/components/stats/listening-over-time'
import { PlayCalendarCard, PodcastCalendarCard } from '@/components/stats/play-calendar'
import { SpotifyView, type SpotifyTimeRange } from '@/components/stats/spotify-view'
import { StatsScope } from '@/components/stats/stats-scope'
import { PodcastTopChart, TopChart, type PodcastTopMetric, type PodcastTopType, type TopMetric, type TopType } from '@/components/stats/top-chart'
import { PodcastTotals, Totals } from '@/components/stats/totals'
import { Card } from '@/components/ui/card'
import { api } from '@/lib/api'
import { comparedLabel, isStatsCompare } from '@/lib/compare'
import { getMode, useMode } from '@/lib/mode'
import { formatPeriod, timeZone } from '@/lib/months'
import { isStatsRange, statsRanges } from '@/lib/stats-ranges'

type StatsSearch = { range: StatsRange; year?: number; month?: number; compare?: StatsCompare }

export const Route = createFileRoute('/_app/stats')({
  // The range, or a year (and month) instead, lives in the URL: shareable, and the back button
  // undoes a change.
  validateSearch: (search: Record<string, unknown>): StatsSearch => {
    const year = Number(search.year)
    const month = Number(search.month)
    const hasYear = Number.isInteger(year) && year >= 1000 && year <= 9999
    return {
      range: isStatsRange(search.range) ? search.range : '30d',
      ...(hasYear && { year }),
      ...(hasYear && Number.isInteger(month) && month >= 1 && month <= 12 && { month }),
      ...(isStatsCompare(search.compare) && { compare: search.compare }),
    }
  },
  loaderDeps: ({ search }) => ({ mode: getMode(), scope: scopeOf(search), compare: compareOf(search) }),
  loader: ({ context, deps: { mode, scope, compare } }) =>
    mode === 'podcasts'
      ? Promise.all([
          context.queryClient.ensureQueryData(podcastStatsOverviewQueryOptions(api, scope, timeZone, compare)),
          context.queryClient.ensureQueryData(
            podcastStatsTopQueryOptions(api, { ...scope, type: 'shows', metric: 'minutes', tz: timeZone, ...(compare && { compare }) }),
          ),
        ])
      : Promise.all([
          context.queryClient.ensureQueryData(statsOverviewQueryOptions(api, scope, timeZone, compare)),
          context.queryClient.ensureQueryData(
            statsTopQueryOptions(api, { ...scope, type: 'tracks', metric: 'plays', tz: timeZone, ...(compare && { compare }) }),
          ),
        ]),
  component: StatsRoute,
})

/** Music or podcast stats, as the mode says; the range or period carries over. */
function StatsRoute() {
  return useMode() === 'podcasts' ? <PodcastStatsPage /> : <StatsPage />
}

/** The API's `period` for a year (`2019`) or month (`2019-03`). */
const periodOf = ({ year, month }: StatsSearch) =>
  year === undefined ? undefined : month === undefined ? String(year) : `${year}-${String(month).padStart(2, '0')}`
/** What to compare with, when the span can be compared: all time can't. */
const compareOf = (search: StatsSearch): StatsCompare | undefined =>
  periodOf(search) === undefined && search.range === 'all' ? undefined : search.compare

const scopeOf = (search: StatsSearch): Scope => {
  const period = periodOf(search)
  return period ? { period } : { range: search.range }
}

function StatsPage() {
  const search = Route.useSearch()
  const { range } = search
  const period = periodOf(search)
  const scope = scopeOf(search)
  const navigate = Route.useNavigate()
  const [topType, setTopType] = useState<TopType>('tracks')
  const [metric, setMetric] = useState<TopMetric>('plays')
  const [spotifyType, setSpotifyType] = useState<'tracks' | 'artists'>('tracks')
  const [spotifyRange, setSpotifyRange] = useState<SpotifyTimeRange>('short_term')

  // Keep showing the previous numbers while a new range loads, instead of flashing.
  const compare = compareOf(search)
  const labelOf = (compared: { from: string; until: string } | null | undefined) =>
    compared && compare ? comparedLabel(compared, { how: compare, range, period }) : undefined
  const overview = useQuery({ ...statsOverviewQueryOptions(api, scope, timeZone, compare), placeholderData: keepPreviousData })
  const top = useQuery({
    ...statsTopQueryOptions(api, { ...scope, type: topType, metric, tz: timeZone, ...(compare && { compare }) }),
    placeholderData: keepPreviousData,
  })
  const genres = useQuery({ ...statsGenresQueryOptions(api, scope, timeZone), placeholderData: keepPreviousData })
  const spotify = useQuery({
    ...spotifyTopQueryOptions(api, { type: spotifyType, timeRange: spotifyRange }),
    placeholderData: keepPreviousData,
  })
  // The years (and months) there are plays in, to pick from.
  const { data: timeline } = useQuery(timelineQueryOptions(api, timeZone))

  const periodLabel = period && formatPeriod(period)
  const rangeLabel = statsRanges.find((option) => option.value === range)!.label
  const keep = search.compare && { compare: search.compare }
  const setRange = (next: StatsRange) => void navigate({ search: { range: next, ...keep }, replace: true })
  const setPeriod = (next: string) => {
    const [year, month] = next.split('-').map(Number) as [number, number | undefined]
    void navigate({ search: { range, year, ...(month && { month }), ...keep }, replace: true })
  }
  const setCompare = (next: StatsCompare | undefined) =>
    void navigate({ search: (prev) => ({ ...prev, compare: next }), replace: true })

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title={periodLabel ? `Your ${periodLabel}` : 'Stats'}
        description={
          periodLabel
            ? `What you listened to in ${periodLabel}, from every play Replay Crate has recorded.`
            : 'What you actually listen to, from every play Replay Crate has recorded.'
        }
      />
      <StatsScope
        range={range}
        period={period}
        months={timeline?.months ?? []}
        onRangeChange={setRange}
        onPeriodChange={setPeriod}
        compare={compare}
        onCompareChange={setCompare}
      />

      {overview.data ? (
        <>
          <ListeningOverTime
            overview={overview.data}
            comparedLabel={labelOf(overview.data.compared)}
            emptyText={periodLabel ? `No plays in ${periodLabel}.` : undefined}
          />
          <Totals
            totals={overview.data.totals}
            compared={overview.data.compared ? { totals: overview.data.compared.totals, label: labelOf(overview.data.compared)! } : undefined}
          />
        </>
      ) : overview.error ? (
        <InlineError error={overview.error} action="Loading stats" />
      ) : (
        <ChartSkeleton />
      )}

      <div className="grid gap-4 lg:grid-cols-2">
        {top.data ? (
          <TopChart
            top={top.data}
            scope={periodLabel ? `in ${periodLabel}` : rangeLabel.toLowerCase()}
            comparedLabel={labelOf(overview.data?.compared)}
            emptyText={periodLabel ? `Nothing played in ${periodLabel}.` : undefined}
            onTypeChange={setTopType}
            onMetricChange={setMetric}
          />
        ) : top.error ? (
          <InlineError error={top.error} action="Loading top lists" />
        ) : (
          <ChartSkeleton />
        )}
        {spotify.data ? (
          <SpotifyView
            top={spotify.data}
            period={periodLabel || undefined}
            onTypeChange={setSpotifyType}
            onTimeRangeChange={setSpotifyRange}
          />
        ) : spotify.error ? (
          <InlineError error={spotify.error} action="Loading Spotify's view" />
        ) : (
          <ChartSkeleton />
        )}
      </div>

      {genres.data ? (
        <GenresOverTime
          stats={genres.data}
          showNew={period !== undefined || range !== 'all'}
          emptyText={periodLabel ? `No plays in ${periodLabel}.` : undefined}
        />
      ) : genres.error ? (
        <InlineError error={genres.error} action="Loading genre stats" />
      ) : (
        <ChartSkeleton />
      )}

      {/* Picking a year for the page turns the calendar to it too. */}
      <PlayCalendarCard key={search.year} initialYear={search.year} />
    </div>
  )
}

/**
 * Podcast stats: time heard over time by show, totals, top shows or episodes, and minutes per
 * day. Spotify keeps no ranking of podcasts, so there's no "Spotify's view" here.
 */
function PodcastStatsPage() {
  const search = Route.useSearch()
  const { range } = search
  const period = periodOf(search)
  const scope = scopeOf(search)
  const navigate = Route.useNavigate()
  const [topType, setTopType] = useState<PodcastTopType>('shows')
  const [metric, setMetric] = useState<PodcastTopMetric>('minutes')
  const compare = compareOf(search)
  const labelOf = (compared: { from: string; until: string } | null | undefined) =>
    compared && compare ? comparedLabel(compared, { how: compare, range, period }) : undefined
  const overview = useQuery({ ...podcastStatsOverviewQueryOptions(api, scope, timeZone, compare), placeholderData: keepPreviousData })
  const top = useQuery({
    ...podcastStatsTopQueryOptions(api, { ...scope, type: topType, metric, tz: timeZone, ...(compare && { compare }) }),
    placeholderData: keepPreviousData,
  })
  const { data: timeline } = useQuery(listensTimelineQueryOptions(api, timeZone))
  const months = (timeline?.months ?? []).map((month) => ({ month: month.month, plays: month.listens }))

  const periodLabel = period && formatPeriod(period)
  const rangeLabel = statsRanges.find((option) => option.value === range)!.label
  const keep = search.compare && { compare: search.compare }
  const setRange = (next: StatsRange) => void navigate({ search: { range: next, ...keep }, replace: true })
  const setPeriod = (next: string) => {
    const [year, month] = next.split('-').map(Number) as [number, number | undefined]
    void navigate({ search: { range, year, ...(month && { month }), ...keep }, replace: true })
  }
  const setCompare = (next: StatsCompare | undefined) =>
    void navigate({ search: (prev) => ({ ...prev, compare: next }), replace: true })

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title={periodLabel ? `Your ${periodLabel} in podcasts` : 'Stats'}
        description={
          periodLabel
            ? `What you listened to in ${periodLabel}, from every podcast listen Replay Crate has recorded.`
            : 'What you actually listen to, from every podcast listen Replay Crate has recorded.'
        }
      />
      <StatsScope
        range={range}
        period={period}
        months={months}
        onRangeChange={setRange}
        onPeriodChange={setPeriod}
        compare={compare}
        onCompareChange={setCompare}
      />

      {overview.data ? (
        <>
          <PodcastListeningOverTime
            overview={overview.data}
            comparedLabel={labelOf(overview.data.compared)}
            emptyText={periodLabel ? `No podcast listens in ${periodLabel}.` : undefined}
          />
          <PodcastTotals
            totals={overview.data.totals}
            compared={overview.data.compared ? { totals: overview.data.compared.totals, label: labelOf(overview.data.compared)! } : undefined}
          />
        </>
      ) : overview.error ? (
        <InlineError error={overview.error} action="Loading stats" />
      ) : (
        <ChartSkeleton />
      )}

      {top.data ? (
        <PodcastTopChart
          top={top.data}
          scope={periodLabel ? `in ${periodLabel}` : rangeLabel.toLowerCase()}
          comparedLabel={labelOf(overview.data?.compared)}
          emptyText={periodLabel ? `Nothing listened to in ${periodLabel}.` : undefined}
          onTypeChange={setTopType}
          onMetricChange={setMetric}
        />
      ) : top.error ? (
        <InlineError error={top.error} action="Loading top lists" />
      ) : (
        <ChartSkeleton />
      )}

      <PodcastCalendarCard key={search.year} initialYear={search.year} />
    </div>
  )
}

function ChartSkeleton() {
  return <Card aria-hidden className="h-72 motion-safe:animate-pulse" />
}
