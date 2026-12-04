import { setEpisodeRating, setTrackRating, type ApiClient } from '@replay-crate/api-client'
import { useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from './api.ts'
import { describeError } from './describe-error.ts'
import { justPlayedRating, rateJustPlayed } from './just-played.ts'

/**
 * `data` with `rating` set on every object that is this track (or episode; Spotify's ids never clash): anything with its `id` and a
 * `rating` field, wherever it sits in a response (plays, the library, a playlist, stats, the
 * player). Unchanged parts keep their identity, so only what changed re-renders.
 */
export function withRating<T>(data: T, trackId: string, rating: number | null): T {
  if (Array.isArray(data)) {
    let changed = false
    const next = data.map((item) => {
      const updated = withRating(item, trackId, rating)
      if (updated !== item) changed = true
      return updated
    })
    return (changed ? next : data) as T
  }
  if (data && typeof data === 'object') {
    const record = data as Record<string, unknown>
    let next: Record<string, unknown> | null = null
    if (record.id === trackId && 'rating' in record && record.rating !== rating) next = { ...record, rating }
    for (const [key, value] of Object.entries(record)) {
      if (value && typeof value === 'object') {
        const updated = withRating(value, trackId, rating)
        if (updated !== value) (next ??= { ...record })[key] = updated
      }
    }
    return (next ?? data) as T
  }
  return data
}

/**
 * Sets `data` on every cached query, keeping when each was fetched. The playback's position ticks on
 * from its fetch time, so stamping it "fetched now" would jump the player back to the last poll.
 */
function rewriteCache(queryClient: QueryClient, rewrite: (queryHash: string, data: unknown) => unknown) {
  for (const query of queryClient.getQueryCache().getAll()) {
    const { data, dataUpdatedAt } = query.state
    if (data === undefined) continue
    const next = rewrite(query.queryHash, data)
    if (next !== data) queryClient.setQueryData(query.queryKey, next, { updatedAt: dataUpdatedAt })
  }
}

/**
 * Rates a track (1–5, or null to clear). Every cached response showing the track changes at
 * once; if the API says no, they all go back and a toast says why.
 */
export function useRateTrack() {
  return useRate('rate-track', setTrackRating)
}

/** Rates an episode, like `useRateTrack`. */
export function useRateEpisode() {
  return useRate('rate-episode', setEpisodeRating)
}

/** The rating shown for this track somewhere in `data`, or undefined when it isn't there. */
function findRating(data: unknown, trackId: string): number | null | undefined {
  if (Array.isArray(data)) {
    for (const item of data) {
      const found = findRating(item, trackId)
      if (found !== undefined) return found
    }
    return undefined
  }
  if (data && typeof data === 'object') {
    const record = data as Record<string, unknown>
    if (record.id === trackId && 'rating' in record) return record.rating as number | null
    for (const value of Object.values(record)) {
      if (value && typeof value === 'object') {
        const found = findRating(value, trackId)
        if (found !== undefined) return found
      }
    }
  }
  return undefined
}

/** The latest rating sent per track, so an earlier one failing doesn't undo a later one. */
const latest = new Map<string, number>()
let sent = 0

/**
 * Whether a query's results depend on ratings: filtered by one (`minRating`, `rated`, a search's
 * `rating:>=4`) or sorted by it. Those are refetched once a rating is saved, since changing a
 * rating can move a row in or out of them, or along them.
 */
export function dependsOnRating(queryKey: readonly unknown[]): boolean {
  // The library's infinite list keeps minRating by position.
  if (queryKey[0] === 'tracks' && queryKey[1] === 'library' && queryKey[2] === 'infinite' && queryKey[4] != null) return true
  const walk = (value: unknown): boolean => {
    if (typeof value === 'string') return value === 'rating' || /\brat(ing|ed):/i.test(value)
    if (Array.isArray(value)) return value.some(walk)
    if (value && typeof value === 'object') {
      return Object.entries(value).some(([key, inner]) => ((key === 'rated' || key === 'minRating') && inner != null) || walk(inner))
    }
    return false
  }
  return queryKey.some(walk)
}

function useRate(name: string, save: (api: ApiClient, id: string, rating: number | null) => Promise<void>) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationKey: [name],
    mutationFn: ({ trackId, rating }: { trackId: string; rating: number | null }) => save(api, trackId, rating),
    onMutate: async ({ trackId, rating }) => {
      // Polls in flight would bring the old rating back.
      await queryClient.cancelQueries({ queryKey: ['player'] })
      let previous: number | null | undefined
      for (const query of queryClient.getQueryCache().getAll()) {
        previous = findRating(query.state.data, trackId)
        if (previous !== undefined) break
      }
      previous ??= justPlayedRating(trackId)
      const id = ++sent
      latest.set(trackId, id)
      rewriteCache(queryClient, (_, data) => withRating(data, trackId, rating))
      // History's just-played rows live outside the cache.
      rateJustPlayed(trackId, rating)
      return { previous, id }
    },
    onError: (error, { trackId }, context) => {
      // Put back only this track's rating, and only if no later rating of it was sent since:
      // everything else in the cache may be newer than when this started.
      if (context && context.previous !== undefined && latest.get(trackId) === context.id) {
        rewriteCache(queryClient, (_, data) => withRating(data, trackId, context.previous!))
        rateJustPlayed(trackId, context.previous)
      }
      const { title, message } = describeError(error)
      toast.error(title, { description: message })
    },
    onSettled: (_data, _error, { trackId }, context) => {
      if (context && latest.get(trackId) === context.id) latest.delete(trackId)
      return queryClient.invalidateQueries({ predicate: (query) => dependsOnRating(query.queryKey) })
    },
  })
}
