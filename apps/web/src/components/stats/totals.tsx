import type { PodcastStatsOverview, StatsOverview } from '@replay-crate/api-client'
import { Card, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card'
import { change } from '@/lib/compare'

/** "3.5 h", "12 h", "45 min". */
const listeningTime = (minutes: number) => {
  const hours = minutes / 60
  return hours >= 1 ? `${hours.toFixed(hours < 10 ? 1 : 0)} h` : `${minutes} min`
}

/** The span the totals are compared with: its totals and what it's called ("September"). */
type Compared<T> = { totals: T; label: string }

type Tile = { label: string; value: string; current: number; previous?: number; previousText?: string }

/** Headline numbers for the selected range (shadcn "section cards" style), with how they changed when comparing. */
export function Totals({ totals, compared }: { totals: StatsOverview['totals']; compared?: Compared<StatsOverview['totals']> }) {
  const was = compared?.totals
  return (
    <Tiles
      compared={compared?.label}
      tiles={[
        { label: 'Plays', value: totals.plays.toLocaleString(), current: totals.plays, previous: was?.plays, previousText: was && `${was.plays.toLocaleString()} plays` },
        {
          label: 'Listening time',
          value: listeningTime(totals.minutes),
          current: totals.minutes,
          previous: was?.minutes,
          previousText: was && listeningTime(was.minutes),
        },
        { label: 'Tracks', value: totals.tracks.toLocaleString(), current: totals.tracks, previous: was?.tracks, previousText: was && `${was.tracks.toLocaleString()} tracks` },
        { label: 'Artists', value: totals.artists.toLocaleString(), current: totals.artists, previous: was?.artists, previousText: was && `${was.artists.toLocaleString()} artists` },
        {
          label: 'New to you',
          value: totals.newTracks.toLocaleString(),
          current: totals.newTracks,
          previous: was?.newTracks,
          previousText: was && `${was.newTracks.toLocaleString()} new`,
        },
      ]}
    />
  )
}

/** The podcast counterpart: listens, time heard, episodes, shows, and episodes finished. */
export function PodcastTotals({
  totals,
  compared,
}: {
  totals: PodcastStatsOverview['totals']
  compared?: Compared<PodcastStatsOverview['totals']>
}) {
  const was = compared?.totals
  return (
    <Tiles
      compared={compared?.label}
      tiles={[
        { label: 'Listens', value: totals.listens.toLocaleString(), current: totals.listens, previous: was?.listens, previousText: was && `${was.listens.toLocaleString()} listens` },
        {
          label: 'Listening time',
          value: listeningTime(totals.minutes),
          current: totals.minutes,
          previous: was?.minutes,
          previousText: was && listeningTime(was.minutes),
        },
        { label: 'Episodes', value: totals.episodes.toLocaleString(), current: totals.episodes, previous: was?.episodes, previousText: was && `${was.episodes.toLocaleString()} episodes` },
        { label: 'Shows', value: totals.shows.toLocaleString(), current: totals.shows, previous: was?.shows, previousText: was && `${was.shows.toLocaleString()} shows` },
        { label: 'Finished', value: totals.finished.toLocaleString(), current: totals.finished, previous: was?.finished, previousText: was && `${was.finished.toLocaleString()} finished` },
      ]}
    />
  )
}

function Tiles({ tiles, compared }: { tiles: Tile[]; compared?: string }) {
  return (
    <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5" aria-label="Totals">
      {tiles.map((tile) => (
        <li key={tile.label}>
          <Card size="sm" className="h-full gap-1">
            <CardHeader>
              <CardDescription>{tile.label}</CardDescription>
              <CardTitle className="text-2xl font-semibold tabular-nums group-data-[size=sm]/card:text-2xl">{tile.value}</CardTitle>
            </CardHeader>
            {compared && tile.previous !== undefined && (
              // Neutral, not green or red: listening more isn't better, or worse.
              <CardFooter className="text-xs text-muted-foreground tabular-nums" title={`${compared}: ${tile.previousText}`}>
                {change(tile.current, tile.previous)} vs {compared}
              </CardFooter>
            )}
          </Card>
        </li>
      ))}
    </ul>
  )
}
