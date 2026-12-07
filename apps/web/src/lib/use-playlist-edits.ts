import { addEpisodesToPlaylist, addToPlaylist, moveInPlaylist, removeEpisodesFromPlaylist, removeFromPlaylist } from '@replay-crate/api-client'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from './api.ts'
import { describeUnavailable, type UnavailableItems } from './unavailable-items.ts'
import { refreshUpNextAfterEdit } from './use-player.ts'

type Edit =
  | { kind: 'add'; playlistId: string; trackIds: string[] }
  | { kind: 'remove'; playlistId: string; trackIds: string[] }
  | { kind: 'move'; playlistId: string; from: number; to: number }
  | { kind: 'add-episodes'; playlistId: string; episodeIds: string[] }
  | { kind: 'remove-episodes'; playlistId: string; episodeIds: string[] }

/**
 * Changes a playlist on Spotify, then refreshes everything that shows playlist contents, and Up
 * next when it's the playlist playing. An add that left out items Spotify no longer has says so in a toast.
 */
export function usePlaylistEdit() {
  const queryClient = useQueryClient()
  return useMutation({
    /** Resolves to what an add left out, or null. */
    mutationFn: async (edit: Edit): Promise<UnavailableItems | null> => {
      switch (edit.kind) {
        case 'add':
          return (await addToPlaylist(api, edit.playlistId, edit.trackIds)).unavailable
        case 'remove':
          await removeFromPlaylist(api, edit.playlistId, edit.trackIds)
          return null
        case 'move':
          await moveInPlaylist(api, edit.playlistId, edit.from, edit.to)
          return null
        case 'add-episodes':
          return (await addEpisodesToPlaylist(api, edit.playlistId, edit.episodeIds)).unavailable
        case 'remove-episodes':
          await removeEpisodesFromPlaylist(api, edit.playlistId, edit.episodeIds)
          return null
      }
    },
    onSuccess: (unavailable) => {
      const leftOut = unavailable && describeUnavailable(unavailable)
      if (leftOut) toast.warning(leftOut)
    },
    onSettled: (_data, _error, edit) => {
      refreshUpNextAfterEdit(queryClient, edit.playlistId)
      return Promise.all([
        queryClient.invalidateQueries({ queryKey: ['playlists'] }),
        queryClient.invalidateQueries({ queryKey: ['tracks'] }),
        queryClient.invalidateQueries({ queryKey: ['episodes'] }),
      ])
    },
  })
}
