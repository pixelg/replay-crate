import {
  genresQueryOptions,
  previewEpisodeRule,
  previewRule,
  type EpisodePlaylistRule,
  type EpisodeRulePreview,
  type PlaylistRule,
  type RulePreview,
} from '@replay-crate/api-client'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { createFileRoute, Link } from '@tanstack/react-router'
import { ArrowLeft, ListMusic, Podcast } from 'lucide-react'
import { cn } from 'cn'
import { useState, type ReactNode } from 'react'
import { AlbumArt } from '../../components/album-art.tsx'
import { EmptyState } from '../../components/empty-state.tsx'
import { StepList, StepTag } from '../../components/playlist-steps.tsx'
import { InlineError } from '../../components/inline-error.tsx'
import { PageHeader } from '../../components/page-header.tsx'
import { Button } from '../../components/ui/button.tsx'
import { Segmented } from '../../components/ui/segmented.tsx'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../components/ui/select.tsx'
import { TextField } from '../../components/ui/text-field.tsx'
import { api } from '../../lib/api.ts'
import { useMode } from '../../lib/mode.ts'
import { useSteps, type StepOp } from '../../lib/playlist-steps.ts'
import { formatRelease } from '../../lib/podcast-format.ts'
import { useCreatePlaylist } from '../../lib/use-create-playlist.ts'

export const Route = createFileRoute('/_app/playlists/new')({
  component: NewPlaylistRoute,
})

/** A playlist of tracks or of episodes, as the mode says. */
function NewPlaylistRoute() {
  return useMode() === 'podcasts' ? <NewEpisodePlaylistPage /> : <NewPlaylistPage />
}

type Kind = PlaylistRule['kind'] | 'empty'
type Range = '7d' | '30d' | '90d' | '1y' | 'all'

const kinds = [
  { value: 'top', label: 'Most played' },
  { value: 'recent', label: 'Recently played' },
  { value: 'on_repeat', label: 'On repeat' },
  { value: 'forgotten', label: 'Forgotten favourites' },
  { value: 'top_rated', label: 'Top rated' },
  { value: 'empty', label: 'Empty' },
] as const satisfies ReadonlyArray<{ value: Kind; label: string }>

const hints: Record<Kind, string> = {
  top: 'Your most played tracks in a time range.',
  recent: 'Everything you played in a time range, newest first.',
  on_repeat: 'Tracks you played 3 or more times in the last two weeks.',
  forgotten: 'Tracks you played 5+ times but not in the last 90 days.',
  top_rated: 'Tracks you rated, best first, then the ones you play most.',
  empty: 'Start from nothing and add tracks from their pages.',
}

const ranges = [
  { value: '7d', label: '7 days' },
  { value: '30d', label: '30 days' },
  { value: '90d', label: '90 days' },
  { value: '1y', label: 'Year' },
  { value: 'all', label: 'All time' },
] as const satisfies ReadonlyArray<{ value: Range; label: string }>

const minRatings = [
  { value: '3', label: '3★ and up' },
  { value: '4', label: '4★ and up' },
  { value: '5', label: '5★ only' },
] as const
type MinRating = (typeof minRatings)[number]['value']

const sizes = [
  { value: '25', label: '25' },
  { value: '50', label: '50' },
  { value: '100', label: '100' },
] as const
type Size = (typeof sizes)[number]['value']

function toRule(kind: Kind, range: Range, limit: number, minRating: number, genre: number | undefined): PlaylistRule | null {
  return kind === 'empty' ? null : ruleFor(kind, range, limit, minRating, genre)
}

function ruleFor(kind: PlaylistRule['kind'], range: Range, limit: number, minRating: number, genre: number | undefined): PlaylistRule {
  const only = genre === undefined ? {} : { genre }
  switch (kind) {
    case 'top':
    case 'recent':
      return { kind, range, limit, ...only }
    case 'on_repeat':
      return { kind, limit, ...only }
    case 'forgotten':
      return { kind, minPlays: 5, idleDays: 90, limit, ...only }
    case 'top_rated':
      return { kind, minRating, limit, ...only }
  }
}

/** The types a further step can be: any but Empty. */
const stepKinds = kinds.filter((kind): kind is Exclude<(typeof kinds)[number], { value: 'empty' }> => kind.value !== 'empty')
type StepOptions = { range: Range; minRating: MinRating; size: Size }

/** A new step's type: something worth adding, or to leave out what was just played. */
const startStep = (op: StepOp) =>
  ({ kind: op === 'subtract' ? 'recent' : 'top_rated', range: '7d', minRating: '4', size: '25' }) as const satisfies {
    kind: PlaylistRule['kind']
  } & StepOptions

const labelOf = <K extends string,>(list: ReadonlyArray<{ value: K; label: string }>, kind: K) =>
  list.find((each) => each.value === kind)?.label

/** Build a playlist from listening history (or an empty one), preview it, then create it on Spotify. */
function NewPlaylistPage() {
  const [kind, setKind] = useState<Kind>('top')
  const [range, setRange] = useState<Range>('30d')
  const [minRating, setMinRating] = useState<MinRating>('4')
  const [size, setSize] = useState<Size>('50')
  const [name, setName] = useState<string | null>(null)
  const [genre, setGenre] = useState<number | undefined>(undefined)
  const { data: genres } = useQuery(genresQueryOptions(api))
  const { steps, add, update, remove } = useSteps<PlaylistRule['kind'], StepOptions>(startStep)

  const rule = toRule(kind, range, Number(size), Number(minRating), genre)
  // The genre narrows every step, as it does the first.
  const stepRules = rule
    ? steps.map((step) => ({ op: step.op, rule: ruleFor(step.kind, step.range, Number(step.size), Number(step.minRating), genre) }))
    : []
  const preview = useQuery({
    queryKey: ['rule-preview', rule, stepRules],
    queryFn: () => previewRule(api, rule!, stepRules),
    enabled: rule !== null,
    placeholderData: keepPreviousData,
  })
  const tracks = rule ? (preview.data?.tracks ?? []) : []
  const suggestedName = rule ? (preview.data?.suggestedName ?? '') : 'New playlist'
  const finalName = (name ?? suggestedName).trim()

  const create = useCreatePlaylist()

  const canCreate = finalName.length > 0 && (kind === 'empty' || tracks.length > 0) && !create.isPending

  return (
    <div className="flex flex-col gap-6">
      <Link to="/playlists" className="inline-flex w-fit items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeft aria-hidden className="size-4" /> Playlists
      </Link>
      <PageHeader title="New playlist" description="Build one from your listening history, then save it to Spotify." />

      {/* Wide screens: the choices on the left, staying in view, the preview beside them. */}
      <div className="grid gap-6 xl:grid-cols-[minmax(0,28rem)_minmax(0,1fr)] xl:items-start xl:gap-10">
        <div className="flex flex-col gap-6 xl:sticky xl:top-18">
          <TypeList label="Playlist type" kinds={kinds} hints={hints} value={kind} onChange={setKind}>
            {kind === 'top_rated' && (
              <OptionRow label="Rating">
                <Segmented label="Minimum rating" value={minRating} onChange={setMinRating} options={minRatings} />
              </OptionRow>
            )}
            {(kind === 'top' || kind === 'recent') && (
              <OptionRow label="Range">
                <Segmented label="Time range" value={range} onChange={setRange} options={ranges} />
              </OptionRow>
            )}
            {kind !== 'empty' && (
              <OptionRow label="Tracks">
                <Segmented label="Number of tracks" value={size} onChange={setSize} options={sizes} />
              </OptionRow>
            )}
          </TypeList>

          {kind !== 'empty' && (
            <>
              <StepList steps={steps} kinds={stepKinds} noun="tracks" onAdd={add} onChange={update} onRemove={remove}>
                {(step, label) => (
                  <>
                    {step.kind === 'top_rated' && (
                      <OptionRow label="Rating">
                        <Segmented
                          label={`${label} minimum rating`}
                          value={step.minRating}
                          onChange={(minRating) => update(step.key, { minRating })}
                          options={minRatings}
                        />
                      </OptionRow>
                    )}
                    {(step.kind === 'top' || step.kind === 'recent') && (
                      <OptionRow label="Range">
                        <Segmented label={`${label} time range`} value={step.range} onChange={(range) => update(step.key, { range })} options={ranges} />
                      </OptionRow>
                    )}
                    {step.op === 'add' && (
                      <OptionRow label="Tracks">
                        <Segmented label={`${label} number of tracks`} value={step.size} onChange={(size) => update(step.key, { size })} options={sizes} />
                      </OptionRow>
                    )}
                  </>
                )}
              </StepList>
              <GenrePicker genres={genres} value={genre} onChange={setGenre} every={steps.length > 0} />
            </>
          )}

          <section className="flex flex-col gap-4 border-t border-border pt-6" aria-label="Details">
            <TextField
              label="Name"
              value={name ?? suggestedName}
              onChange={(event) => setName(event.target.value)}
              maxLength={100}
            />
            <p className="text-xs text-muted-foreground">
              Spotify makes playlists created by apps public. You can make it private in the Spotify app afterwards.
            </p>
            <div className="flex flex-wrap items-center gap-3">
              <Button onClick={() => create.mutate({ name: finalName, trackIds: tracks.map((track) => track.id) })} disabled={!canCreate}>
                {create.isPending ? 'Creating…' : kind === 'empty' ? 'Create playlist' : `Create with ${tracks.length} tracks`}
              </Button>
              {create.error && <InlineError error={create.error} action="Creating the playlist" />}
            </div>
          </section>

        </div>
        {rule ? (
          <Preview
            tracks={tracks}
            isLoading={preview.isPending}
            error={preview.error}
            stepLabels={steps.map((step) => (step.op === 'add' ? labelOf(stepKinds, step.kind) : undefined))}
          />
        ) : (
          <div aria-hidden className="hidden xl:block" />
        )}
      </div>
    </div>
  )
}

/**
 * Only tracks of one genre (any of their artists'), or all of them: the genres in the user's plays,
 * most played first, as History lists them.
 */
function GenrePicker({
  genres,
  value,
  onChange,
  every,
}: {
  genres: Array<{ id: number; name: string; playCount: number }> | undefined
  value: number | undefined
  onChange: (genre: number | undefined) => void
  /** There are further steps, which the genre narrows too. */
  every: boolean
}) {
  const items = [
    { value: 'all', label: 'All genres' },
    ...(genres ?? []).map((known) => ({ value: String(known.id), label: known.name, count: known.playCount })),
  ]
  const none = genres !== undefined && genres.length === 0
  return (
    <OptionRow label="Genre">
      <Select
        items={items}
        value={value === undefined ? 'all' : String(value)}
        onValueChange={(next) => onChange(next && next !== 'all' ? Number(next) : undefined)}
        disabled={none}
      >
        <SelectTrigger className="w-56" size="sm" aria-label="Genre">
          <SelectValue />
        </SelectTrigger>
        <SelectContent className="max-h-80 rounded-xl">
          {items.map((item) => (
            <SelectItem key={item.value} value={item.value} className="rounded-lg">
              {item.label}
              {'count' in item && <span className="ms-auto ps-3 text-xs text-muted-foreground tabular-nums">{item.count.toLocaleString()}</span>}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {every && !none && <span className="text-xs text-muted-foreground">For every step</span>}
      {none && <span className="basis-full text-xs text-muted-foreground">Genres fill in as Replay Crate looks up your artists.</span>}
    </OptionRow>
  )
}

/**
 * The playlist types as a list, one row each: the chosen one opens to say what it picks and show
 * its options (`children`), so every option sits under the type it belongs to.
 */
function TypeList<K extends string>({
  label,
  kinds,
  hints,
  value,
  onChange,
  children,
}: {
  label: string
  kinds: ReadonlyArray<{ value: K; label: string }>
  hints: Record<K, string>
  value: K
  onChange: (kind: K) => void
  children: ReactNode
}) {
  return (
    <ul aria-label={label} className="flex flex-col gap-1.5">
      {kinds.map((option) => {
        const chosen = option.value === value
        return (
          <li key={option.value} className={cn('rounded-lg border', chosen ? 'border-primary bg-card' : 'border-border')}>
            <button
              type="button"
              aria-pressed={chosen}
              onClick={() => onChange(option.value)}
              className={cn(
                'w-full rounded-lg px-3 py-2 text-left text-sm font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
                !chosen && 'text-muted-foreground hover:bg-accent hover:text-foreground',
              )}
            >
              {option.label}
            </button>
            {chosen && (
              <div className="flex flex-col gap-3 px-3 pb-3">
                <p className="text-sm text-muted-foreground">{hints[option.value]}</p>
                {children}
              </div>
            )}
          </li>
        )
      })}
    </ul>
  )
}

/** One of a type's options: a short label in a column of its own, then the control. */
function OptionRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
      {/* The control carries its own accessible name; this is the visible one. */}
      <span aria-hidden className="w-16 shrink-0 text-muted-foreground">
        {label}
      </span>
      {children}
    </div>
  )
}

type EpisodeKind = EpisodePlaylistRule['kind'] | 'empty'

const episodeKinds = [
  { value: 'unfinished', label: 'Unfinished' },
  { value: 'newest_from_shows', label: 'New from your shows' },
  { value: 'recently_played', label: 'Recently played' },
  { value: 'top_rated', label: 'Top rated' },
  { value: 'empty', label: 'Empty' },
] as const satisfies ReadonlyArray<{ value: EpisodeKind; label: string }>

const episodeHints: Record<EpisodeKind, string> = {
  unfinished: "Episodes you started and haven't finished, the most recently listened first.",
  newest_from_shows: "The latest episodes of the shows you follow on Spotify that you haven't finished, newest first.",
  recently_played: 'Every episode you listened to in a time range, the latest first.',
  top_rated: 'Episodes you rated, best first.',
  empty: 'Start from nothing and add episodes from their rows or pages.',
}

const newWithin = [
  { value: '7', label: 'This week' },
  { value: '14', label: 'Two weeks' },
  { value: '30', label: 'A month' },
] as const

type NewWithin = (typeof newWithin)[number]['value']

function toEpisodeRule(
  kind: EpisodeKind,
  range: Range,
  limit: number,
  minRating: number,
  days: number,
  followedOnly: boolean,
): EpisodePlaylistRule | null {
  return kind === 'empty' ? null : episodeRuleFor(kind, range, limit, minRating, days, followedOnly)
}

function episodeRuleFor(
  kind: EpisodePlaylistRule['kind'],
  range: Range,
  limit: number,
  minRating: number,
  days: number,
  followedOnly: boolean,
): EpisodePlaylistRule {
  switch (kind) {
    case 'unfinished':
      return { kind, limit, followedOnly }
    case 'newest_from_shows':
      return { kind, days, limit }
    case 'recently_played':
      return { kind, range, limit }
    case 'top_rated':
      return { kind, minRating, limit }
  }
}

const episodeStepKinds = episodeKinds.filter(
  (kind): kind is Exclude<(typeof episodeKinds)[number], { value: 'empty' }> => kind.value !== 'empty',
)
type EpisodeStepOptions = { range: Range; minRating: MinRating; size: Size; days: NewWithin; followedOnly: boolean }

/** A new step's type: new episodes to add, what was just heard to leave out, or the ones rated well. */
const startEpisodeStep = (op: StepOp) =>
  ({
    kind: op === 'add' ? 'newest_from_shows' : op === 'subtract' ? 'recently_played' : 'top_rated',
    range: '7d',
    minRating: '4',
    size: '25',
    days: '14',
    followedOnly: false,
  }) as const satisfies { kind: EpisodePlaylistRule['kind'] } & EpisodeStepOptions

/** Podcast mode: a playlist of episodes, from where you are in them, your shows, or your ratings. */
function NewEpisodePlaylistPage() {
  const [kind, setKind] = useState<EpisodeKind>('unfinished')
  const [range, setRange] = useState<Range>('7d')
  const [minRating, setMinRating] = useState<MinRating>('4')
  const [days, setDays] = useState<NewWithin>('14')
  const [size, setSize] = useState<Size>('25')
  const [name, setName] = useState<string | null>(null)
  const [followedOnly, setFollowedOnly] = useState(false)
  const { steps, add, update, remove } = useSteps<EpisodePlaylistRule['kind'], EpisodeStepOptions>(startEpisodeStep)

  const rule = toEpisodeRule(kind, range, Number(size), Number(minRating), Number(days), followedOnly)
  const stepRules = rule
    ? steps.map((step) => ({
        op: step.op,
        rule: episodeRuleFor(step.kind, step.range, Number(step.size), Number(step.minRating), Number(step.days), step.followedOnly),
      }))
    : []
  const preview = useQuery({
    queryKey: ['episode-rule-preview', rule, stepRules],
    queryFn: () => previewEpisodeRule(api, rule!, stepRules),
    enabled: rule !== null,
    placeholderData: keepPreviousData,
  })
  const episodes = rule ? (preview.data?.episodes ?? []) : []
  const suggestedName = rule ? (preview.data?.suggestedName ?? '') : 'New playlist'
  const finalName = (name ?? suggestedName).trim()
  const create = useCreatePlaylist()
  const canCreate = finalName.length > 0 && (kind === 'empty' || episodes.length > 0) && !create.isPending

  return (
    <div className="flex flex-col gap-6">
      <Link to="/playlists" className="inline-flex w-fit items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeft aria-hidden className="size-4" /> Playlists
      </Link>
      <PageHeader title="New playlist" description="Line up episodes from your podcast listening, then save the playlist to Spotify." />

      <div className="grid gap-6 xl:grid-cols-[minmax(0,28rem)_minmax(0,1fr)] xl:items-start xl:gap-10">
        <div className="flex flex-col gap-6 xl:sticky xl:top-18">
          <TypeList label="Playlist type" kinds={episodeKinds} hints={episodeHints} value={kind} onChange={setKind}>
            {kind === 'top_rated' && (
              <OptionRow label="Rating">
                <Segmented label="Minimum rating" value={minRating} onChange={setMinRating} options={minRatings} />
              </OptionRow>
            )}
            {kind === 'recently_played' && (
              <OptionRow label="Range">
                <Segmented label="Time range" value={range} onChange={setRange} options={ranges} />
              </OptionRow>
            )}
            {kind === 'newest_from_shows' && (
              <OptionRow label="Released">
                <Segmented label="Released within" value={days} onChange={setDays} options={newWithin} />
              </OptionRow>
            )}
            {kind === 'unfinished' && (
              <OptionRow label="Shows">
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={followedOnly}
                    onChange={(event) => setFollowedOnly(event.target.checked)}
                    className="size-4 accent-primary"
                  />
                  Only shows you follow
                </label>
              </OptionRow>
            )}
            {kind !== 'empty' && (
              <OptionRow label="Episodes">
                <Segmented label="Number of episodes" value={size} onChange={setSize} options={sizes} />
              </OptionRow>
            )}
          </TypeList>

          {kind !== 'empty' && (
            <StepList steps={steps} kinds={episodeStepKinds} noun="episodes" onAdd={add} onChange={update} onRemove={remove}>
              {(step, label) => (
                <>
                  {step.kind === 'top_rated' && (
                    <OptionRow label="Rating">
                      <Segmented
                        label={`${label} minimum rating`}
                        value={step.minRating}
                        onChange={(minRating) => update(step.key, { minRating })}
                        options={minRatings}
                      />
                    </OptionRow>
                  )}
                  {step.kind === 'recently_played' && (
                    <OptionRow label="Range">
                      <Segmented label={`${label} time range`} value={step.range} onChange={(range) => update(step.key, { range })} options={ranges} />
                    </OptionRow>
                  )}
                  {step.kind === 'newest_from_shows' && (
                    <OptionRow label="Released">
                      <Segmented label={`${label} released within`} value={step.days} onChange={(days) => update(step.key, { days })} options={newWithin} />
                    </OptionRow>
                  )}
                  {step.kind === 'unfinished' && (
                    <OptionRow label="Shows">
                      <label className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={step.followedOnly}
                          onChange={(event) => update(step.key, { followedOnly: event.target.checked })}
                          className="size-4 accent-primary"
                        />
                        Only shows you follow
                      </label>
                    </OptionRow>
                  )}
                  {step.op === 'add' && (
                    <OptionRow label="Episodes">
                      <Segmented label={`${label} number of episodes`} value={step.size} onChange={(size) => update(step.key, { size })} options={sizes} />
                    </OptionRow>
                  )}
                </>
              )}
            </StepList>
          )}

          <section className="flex flex-col gap-4 border-t border-border pt-6" aria-label="Details">
            <TextField label="Name" value={name ?? suggestedName} onChange={(event) => setName(event.target.value)} maxLength={100} />
            <p className="text-xs text-muted-foreground">
              Spotify makes playlists created by apps public. You can make it private in the Spotify app afterwards.
            </p>
            <div className="flex flex-wrap items-center gap-3">
              <Button
                onClick={() => create.mutate({ name: finalName, trackIds: [], episodeIds: episodes.map((episode) => episode.id) })}
                disabled={!canCreate}
              >
                {create.isPending ? 'Creating…' : kind === 'empty' ? 'Create playlist' : `Create with ${episodes.length} episodes`}
              </Button>
              {create.error && <InlineError error={create.error} action="Creating the playlist" />}
            </div>
          </section>

        </div>
        {rule ? (
          <EpisodePreview
            episodes={episodes}
            isLoading={preview.isPending}
            error={preview.error}
            stepLabels={steps.map((step) => (step.op === 'add' ? labelOf(episodeStepKinds, step.kind) : undefined))}
          />
        ) : (
          <div aria-hidden className="hidden xl:block" />
        )}
      </div>
    </div>
  )
}

function EpisodePreview({
  episodes,
  isLoading,
  error,
  stepLabels,
}: {
  episodes: EpisodeRulePreview['episodes']
  isLoading: boolean
  error: unknown
  /** Each further step's type, for an adding step; tags the episodes it brought in. */
  stepLabels: ReadonlyArray<string | undefined>
}) {
  if (error) return <InlineError error={error} action="Loading the preview" />
  if (isLoading) return <p className="text-sm text-muted-foreground">Finding episodes…</p>
  if (!episodes.length) {
    return (
      <EmptyState icon={Podcast} title="Nothing matches yet">
        No episodes for this one yet. Try another kind or a longer time range, or come back after more listening.
      </EmptyState>
    )
  }
  return (
    <section aria-label="Preview">
      <h2 className="mb-2 font-semibold">Preview</h2>
      <ol className="flex flex-col divide-y divide-border">
        {episodes.map((episode, index) => (
          <li key={episode.id} className="flex items-center gap-3 py-2">
            <span className="w-6 shrink-0 text-right text-sm text-muted-foreground tabular-nums">{index + 1}</span>
            <AlbumArt src={episode.thumbUrl} className="size-10" />
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium">{episode.name}</p>
              <p className="truncate text-xs text-muted-foreground">{episode.show.name}</p>
            </div>
            <StepTag step={episode.step} labels={stepLabels} />
            <span className="shrink-0 text-xs text-muted-foreground">{formatRelease(episode.releaseDate)}</span>
          </li>
        ))}
      </ol>
    </section>
  )
}

function Preview({
  tracks,
  isLoading,
  error,
  stepLabels,
}: {
  tracks: RulePreview['tracks']
  isLoading: boolean
  error: unknown
  /** Each further step's type, for an adding step; tags the tracks it brought in. */
  stepLabels: ReadonlyArray<string | undefined>
}) {
  if (error) return <InlineError error={error} action="Loading the preview" />
  if (isLoading) return <p className="text-sm text-muted-foreground">Finding tracks…</p>
  if (!tracks.length) {
    return (
      <EmptyState icon={ListMusic} title="Nothing matches yet">
        Not enough listening history for this one. Try a longer time range, or come back after more plays are recorded.
      </EmptyState>
    )
  }
  return (
    <section aria-label="Preview">
      <h2 className="mb-2 font-semibold">Preview</h2>
      <ol className="flex flex-col divide-y divide-border">
        {tracks.map((track, index) => (
          <li key={track.id} className="flex items-center gap-3 py-2">
            <span className="w-6 shrink-0 text-right text-sm text-muted-foreground tabular-nums">{index + 1}</span>
            <AlbumArt src={track.album.thumbUrl} className="size-10" />
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium">{track.name}</p>
              <p className="truncate text-xs text-muted-foreground">{track.artists.map((artist) => artist.name).join(', ')}</p>
            </div>
            <StepTag step={track.step} labels={stepLabels} />
            <span className="shrink-0 text-sm tabular-nums">
              {track.playCount} {track.playCount === 1 ? 'play' : 'plays'}
            </span>
          </li>
        ))}
      </ol>
    </section>
  )
}
