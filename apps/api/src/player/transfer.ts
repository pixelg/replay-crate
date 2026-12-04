import { SpotifyApiError } from '@replay-crate/spotify'
import type { AppDeps } from '../deps.ts'
import { sleep } from './play-item.ts'

// Moving playback to a device. A sleeping speaker (an Echo Dot, say) can wake on the first ask
// while Spotify still answers it "not found", so the ask is repeated before that's believed.

/** How long to wait before each further try. */
export const TRANSFER_RETRY_DELAYS_MS = [1_000, 2_000] as const

/** Transfers playback, retrying while Spotify can't reach the device (404); then throws its refusal. */
export async function transferPlayback(
  deps: Pick<AppDeps, 'spotify' | 'sleep'>,
  token: string,
  deviceId: string,
  { play }: { play?: boolean },
): Promise<void> {
  const { spotify, sleep: wait = sleep } = deps
  for (let attempt = 0; ; attempt++) {
    try {
      await spotify.transferPlayback(token, deviceId, { play })
      if (attempt) console.info(`[player] transfer to ${deviceId} went through on try ${attempt + 1}`)
      return
    } catch (error) {
      if (!(error instanceof SpotifyApiError) || error.status !== 404) throw error
      console.warn(`[player] transfer to ${deviceId} refused on try ${attempt + 1} (${error.reason ?? 'no reason'}): ${error.message}`)
      const delay = TRANSFER_RETRY_DELAYS_MS[attempt]
      if (delay === undefined) throw error
      await wait(delay)
    }
  }
}
