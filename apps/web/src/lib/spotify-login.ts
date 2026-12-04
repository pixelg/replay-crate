import { buildAuthorizeUrl, createCodeChallenge, createCodeVerifier, createState } from '@replay-crate/spotify'
import { ENV } from 'varlock/env'

export const PENDING_LOGIN_KEY = 'replay-crate:pending-login'

type PendingLogin = { verifier: string; state: string }

/** Starts the PKCE flow: remember the verifier + state for this tab, then go to Spotify. */
export async function startSpotifyLogin(): Promise<void> {
  const pending: PendingLogin = { verifier: createCodeVerifier(), state: createState() }
  sessionStorage.setItem(PENDING_LOGIN_KEY, JSON.stringify(pending))

  window.location.assign(
    buildAuthorizeUrl({
      clientId: ENV.SPOTIFY_CLIENT_ID,
      redirectUri: ENV.SPOTIFY_REDIRECT_URI,
      state: pending.state,
      codeChallenge: await createCodeChallenge(pending.verifier),
    }),
  )
}

/**
 * Reads the pending login. It stays until `forgetPendingLogin()`, so a code exchange that
 * never reached the API (offline, server down) can be retried.
 */
export function readPendingLogin(): PendingLogin | null {
  const raw = sessionStorage.getItem(PENDING_LOGIN_KEY)
  if (!raw) return null
  try {
    const value = JSON.parse(raw) as Partial<PendingLogin>
    return typeof value.verifier === 'string' && typeof value.state === 'string'
      ? { verifier: value.verifier, state: value.state }
      : null
  } catch {
    return null
  }
}

/** Forgets the pending login once the API has answered the exchange, so a callback URL can only be used once. */
export function forgetPendingLogin(): void {
  sessionStorage.removeItem(PENDING_LOGIN_KEY)
}
