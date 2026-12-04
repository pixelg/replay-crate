import {
  devicesQueryOptions,
  expectedPlayback,
  forgetDevice,
  isApiError,
  moveInUpNext,
  playbackQueryOptions,
  progressAt,
  queueQueryOptions,
  sendPlayerCommand,
  type Device,
  type Playback,
  type PlayContext,
  type PlayerItem,
  type PlayerCommand,
} from '@replay-crate/api-client'
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { api } from './api.ts'
import { playlistIdOf } from './play-context.ts'

const PLAYBACK_KEY = playbackQueryOptions(api).queryKey

/**
 * Spotify takes a moment to reflect a command in its state: ask again after the first delay, and
 * once more after the second, since it's sometimes slower.
 */
const SETTLE_MS = [600, 2_500] as const

/**
 * How long to wait before each further try at moving playback. A sleeping speaker (an Echo Dot,
 * say) can wake on the first ask while Spotify still answers it "not found".
 */
const TRANSFER_RETRY_DELAYS_MS = [1_000, 2_000] as const
export const TRANSFER_TRIES = TRANSFER_RETRY_DELAYS_MS.length + 1

/** A move of playback on its way, and which try it's on (from 1). */
export type Connecting = { deviceId: string; attempt: number }

/** A refused command's message goes after this long, if playback hasn't moved on before then. */
export const REFUSAL_SHOWN_MS = 10_000

/** Where and what is playing: once this changes, an earlier refusal is old news. */
const situationOf = (playback: Playback | null | undefined) =>
  playback ? `${playback.device.id}|${playback.item?.uri ?? ''}|${playback.isPlaying}` : 'none'

/**
 * What Spotify is playing, polled every few seconds while music plays (less when idle, never
 * in a background tab), with the position ticking along locally in between.
 */
export function usePlayback() {
  const queryClient = useQueryClient()
  const query = useQuery(playbackQueryOptions(api))
  const playback = query.data ?? null
  const now = useNow(Boolean(playback?.isPlaying))
  const progressMs = playback ? progressAt(playback, query.dataUpdatedAt, now) : 0

  // When the item runs out, the next one has started: ask rather than wait for the next poll.
  const endedUri = useRef<string | null>(null)
  const uri = playback?.item?.uri ?? null
  const ended = Boolean(playback?.isPlaying && playback.item && progressMs >= playback.item.durationMs)
  useEffect(() => {
    if (!ended || endedUri.current === uri) return
    endedUri.current = uri
    void queryClient.invalidateQueries({ queryKey: PLAYBACK_KEY, exact: true })
  }, [ended, uri, queryClient])

  return { playback, progressMs, error: query.error, isPending: query.isPending }
}

/**
 * Whether Spotify is playing right now, from the same polled playback. Components that only need
 * this (the logo) don't re-render as the position ticks.
 */
export function useIsPlaying() {
  return useQuery({ ...playbackQueryOptions(api), select: (playback) => Boolean(playback?.isPlaying) }).data ?? false
}

/** The id of the track playing right now (not paused), or null; re-renders only when it changes. */
export function usePlayingTrackId() {
  return (
    useQuery({
      ...playbackQueryOptions(api),
      select: (playback) => (playback?.isPlaying && playback.item?.type === 'track' ? playback.item.id : null),
    }).data ?? null
  )
}

/** The id of the episode playing right now (not paused), or null; re-renders only when it changes. */
export function usePlayingEpisodeId() {
  return (
    useQuery({
      ...playbackQueryOptions(api),
      select: (playback) => (playback?.isPlaying && playback.item?.type === 'episode' ? playback.item.id : null),
    }).data ?? null
  )
}

/**
 * The id of the playlist playing right now (not paused, and not a queued item between its
 * tracks), or null; re-renders only when it changes.
 */
export function usePlayingPlaylistId() {
  return (
    useQuery({
      ...playbackQueryOptions(api),
      select: (playback) => (playback?.isPlaying && !playback.fromQueue ? playlistIdOf(playback.context) : null),
    }).data ?? null
  )
}

/**
 * What Spotify has loaded right now, playing or paused, and where from (no context for an item
 * the user queued); null once it reports nothing. Re-renders only when that changes, not as the
 * position ticks.
 */
export function useNowPlaying(): { item: PlayerItem; context: PlayContext | null; isPlaying: boolean } | null {
  return (
    useQuery({
      ...playbackQueryOptions(api),
      select: (playback) =>
        playback?.item
          ? { item: playback.item, context: playback.fromQueue ? null : playback.context, isPlaying: playback.isPlaying }
          : null,
    }).data ?? null
  )
}

/** Up next, fetched again whenever the playing item changes. */
export function useQueue(currentUri: string | null, { enabled = true } = {}) {
  return useQuery({ ...queueQueryOptions(api, currentUri), enabled: enabled && currentUri !== null })
}

export function useDevices({ enabled = true } = {}) {
  return useQuery({ ...devicesQueryOptions(api), enabled })
}

/**
 * Sends player commands. What a command predictably changes (pause, resume, seek, shuffle,
 * repeat, volume) shows at once and is rolled back if Spotify refuses; then playback, and the
 * queue or devices when the command touches them, are fetched again as Spotify catches up.
 */
export function usePlayerControls() {
  const queryClient = useQueryClient()
  // What playback looked like when the last command was refused.
  const refusedIn = useRef<string | null>(null)
  const lateLook = useRef<{ timer?: ReturnType<typeof setTimeout>; kinds: Set<PlayerCommand['kind']> }>({ kinds: new Set() })
  const [connecting, setConnecting] = useState<Connecting | null>(null)
  // The last transfer asked for: picking another device ends the tries at the one before.
  const latestTransfer = useRef<PlayerCommand | null>(null)

  async function transfer(command: Extract<PlayerCommand, { kind: 'transfer' }>) {
    latestTransfer.current = command
    for (let attempt = 1; ; attempt++) {
      setConnecting({ deviceId: command.deviceId, attempt })
      try {
        await sendPlayerCommand(api, command)
        break
      } catch (error) {
        if (latestTransfer.current !== command) throw error
        const delay = TRANSFER_RETRY_DELAYS_MS[attempt - 1]
        const unreachable = isApiError(error) && (error.code === 'not_found' || error.code === 'no_active_device')
        if (!unreachable || delay === undefined) {
          setConnecting(null)
          throw error
        }
        await new Promise((resolve) => setTimeout(resolve, delay))
        if (latestTransfer.current !== command) throw error
      }
    }
    if (latestTransfer.current === command) setConnecting(null)
  }

  const mutation = useMutation({
    mutationKey: ['player', 'command'],
    mutationFn: (command: PlayerCommand) => (command.kind === 'transfer' ? transfer(command) : sendPlayerCommand(api, command)),
    onMutate: async (command) => {
      await queryClient.cancelQueries({ queryKey: PLAYBACK_KEY, exact: true })
      const previous = queryClient.getQueryData<Playback | null>(PLAYBACK_KEY)
      const fetchedAt = queryClient.getQueryState(PLAYBACK_KEY)?.dataUpdatedAt ?? Date.now()
      if (!previous) return {}
      const expected = expectedPlayback(previous, command, fetchedAt, Date.now())
      // Transfer, next and the like show nothing ahead of Spotify: nothing to undo if they fail.
      if (expected === previous) return {}
      // What the cache holds: structural sharing stores a copy, so compare against that later.
      const shown = queryClient.setQueryData(PLAYBACK_KEY, expected)
      return { previous, fetchedAt, expected: shown }
    },
    onError: (error, _command, context) => {
      // Undo the guess, unless a poll has replaced it since (that's newer than what it replaced).
      // Stamped with when it was fetched, so the position carries on from there, not from now.
      if (context?.expected && queryClient.getQueryData(PLAYBACK_KEY) === context.expected) {
        queryClient.setQueryData(PLAYBACK_KEY, context.previous, { updatedAt: context.fetchedAt })
      }
      refusedIn.current = situationOf(queryClient.getQueryData<Playback | null>(PLAYBACK_KEY))
      // A reconnect or re-auth banner may need to show now.
      if (isApiError(error) && (error.code === 'reauth_required' || error.code === 'missing_scopes')) {
        void queryClient.invalidateQueries({ queryKey: ['me'] })
      }
    },
    onSettled: (_data, _error, command) => {
      const [first, second] = SETTLE_MS
      // One late look for a burst of commands (arrow keys on a slider, say), not one each. The
      // command counts as sent after the first look; the late one doesn't hold it up.
      const late = lateLook.current
      late.kinds.add(command.kind)
      clearTimeout(late.timer)
      late.timer = setTimeout(() => {
        refetchAfter(queryClient, late.kinds)
        late.kinds.clear()
      }, second)
      return new Promise<void>((resolve) =>
        setTimeout(() => {
          refetchAfter(queryClient, [command.kind])
          resolve()
        }, first),
      )
    },
  })

  // A refusal explains a moment, not a lasting state: it goes once playback has moved on (music
  // playing somewhere after "no active device", say), and after a while regardless.
  // Read from the cache only: this hook runs in every track row, and mustn't poll from each.
  const situation = useQuery({ ...playbackQueryOptions(api), enabled: false, select: situationOf }).data
  const { error, reset } = mutation
  useEffect(() => {
    if (error && situation !== undefined && situation !== refusedIn.current) reset()
  }, [error, situation, reset])
  useEffect(() => {
    if (!error) return
    const timer = setTimeout(reset, REFUSAL_SHOWN_MS)
    return () => clearTimeout(timer)
  }, [error, reset])

  return {
    send: mutation.mutate,
    /** The transfer being tried now, if any. */
    connecting,
    error: mutation.error,
    /** The last command sent, which `error` belongs to. */
    command: mutation.variables,
    isSending: mutation.isPending,
    /** A command that changes Up next (what plays next, or the order) is on its way. */
    isChangingUpNext: mutation.isPending && mutation.variables !== undefined && QUEUE_CHANGERS.has(mutation.variables.kind),
    reset: mutation.reset,
  }
}

/** Forgets a device played on before, then lists devices again. */
export function useForgetDevice() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (device: Device) => forgetDevice(api, device.rememberedId),
    onSettled: () => queryClient.invalidateQueries({ queryKey: devicesQueryOptions(api).queryKey }),
  })
}

/**
 * Fetches Up next again after the playlist playing changed (a move, an add or a removal), and
 * once more a little later, as Spotify takes a moment to play the new order. Other playlists
 * don't touch it, so their edits cost no calls.
 */
export function refreshUpNextAfterEdit(queryClient: QueryClient, playlistId: string) {
  const playback = queryClient.getQueryData<Playback | null>(PLAYBACK_KEY)
  if (playlistIdOf(playback?.context) !== playlistId) return
  const refetch = () => void queryClient.invalidateQueries({ queryKey: ['player', 'queue'] })
  refetch()
  setTimeout(refetch, SETTLE_MS[1])
}

/**
 * Moves an item in Up next (by moving it in the playing playlist). Up next is fetched again once
 * Spotify has had a moment to play the new order, and shows what Spotify then says.
 */
export function useMoveInUpNext() {
  const queryClient = useQueryClient()
  const refetchQueue = () => void queryClient.invalidateQueries({ queryKey: ['player', 'queue'] })
  return useMutation({
    mutationFn: (move: { uri: string; index: number; toIndex: number }) => moveInUpNext(api, move),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['playlists'] })
      setTimeout(refetchQueue, SETTLE_MS[1])
    },
    onError: refetchQueue,
  })
}

/** Commands that change Up next: what plays next, or the order it plays in. */
const QUEUE_CHANGERS = new Set<PlayerCommand['kind']>(['next', 'previous', 'play', 'queue', 'playQueued', 'shuffle', 'repeat'])

/** Fetches playback again after commands, and the queue or devices when they touch them. */
function refetchAfter(queryClient: QueryClient, kinds: Iterable<PlayerCommand['kind']>) {
  const sent = [...kinds]
  void queryClient.invalidateQueries({ queryKey: PLAYBACK_KEY, exact: true })
  if (sent.some((kind) => QUEUE_CHANGERS.has(kind))) {
    void queryClient.invalidateQueries({ queryKey: ['player', 'queue'] })
  }
  if (sent.some((kind) => kind === 'transfer' || kind === 'volume')) {
    void queryClient.invalidateQueries({ queryKey: ['player', 'devices'] })
  }
}

/** The current time, re-read every half second while `ticking`. */
function useNow(ticking: boolean) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!ticking) return
    const timer = setInterval(() => setNow(Date.now()), 500)
    return () => clearInterval(timer)
  }, [ticking])
  return now
}
