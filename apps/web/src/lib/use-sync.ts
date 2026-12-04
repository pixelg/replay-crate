import { isApiError, syncNow } from '@replay-crate/api-client'
import { useIsMutating, useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { api } from './api.ts'

export const SYNC_KEY = ['sync']

/**
 * Refetches what's worked out from plays once new ones are in: play counts, every stat (genres and
 * the calendar too) and On this day. Not Spotify's own top lists: those don't come from our plays.
 */
export function invalidatePlayCounts(queryClient: QueryClient) {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: ['tracks'] }),
    queryClient.invalidateQueries({ queryKey: ['stats'], predicate: ({ queryKey }) => queryKey[1] !== 'spotify-top' }),
    queryClient.invalidateQueries({ queryKey: ['history', 'on-this-day'] }),
  ])
}

/**
 * Pulls new plays from Spotify and refreshes history; play counts and stats too when anything
 * arrived.
 */
export function useSync() {
  const queryClient = useQueryClient()
  const mutation = useMutation({
    mutationKey: SYNC_KEY,
    mutationFn: () => syncNow(api),
    onSuccess: (result) => {
      if (result.inserted > 0) void invalidatePlayCounts(queryClient)
      // History shows when it last synced, so it's fetched again either way.
      return Promise.all([
        queryClient.invalidateQueries({ queryKey: ['plays'] }),
        queryClient.invalidateQueries({ queryKey: ['gaps'] }),
      ])
    },
    onError: (error) => {
      // The session knows about the expiry now; refetch /me so the reconnect banner shows.
      if (isApiError(error) && error.code === 'reauth_required') void queryClient.invalidateQueries({ queryKey: ['me'] })
    },
  })
  // True while any sync runs, including the automatic ones.
  const isSyncing = useIsMutating({ mutationKey: SYNC_KEY }) > 0
  return { sync: mutation.mutate, isSyncing, error: mutation.error }
}
