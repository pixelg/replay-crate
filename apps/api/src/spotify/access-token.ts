import { schema } from '@replay-crate/db'
import { SpotifyAuthError } from '@replay-crate/spotify'
import { and, eq } from 'drizzle-orm'
import type { AppDeps } from '../deps.ts'

/** The user must log in with Spotify again (refresh token expired or revoked). */
export class ReauthRequiredError extends Error {
  constructor(userId: string) {
    super(`Spotify authorization for ${userId} has expired`)
    this.name = 'ReauthRequiredError'
  }
}

/** Refresh this long before expiry so a token never dies mid-request. */
const EXPIRY_MARGIN_MS = 60_000

/** Refreshes in flight in this process, per database and user, so concurrent callers share one. */
const refreshing = new WeakMap<object, Map<string, Promise<string>>>()

/**
 * Returns a usable Spotify access token for the user, refreshing and persisting it
 * when it's about to expire. Tokens live in Postgres, so every API instance shares them.
 */
export async function getAccessToken(deps: AppDeps, userId: string): Promise<string> {
  const { db, cipher } = deps
  const now = deps.now?.() ?? new Date()

  const [user] = await db.select().from(schema.users).where(eq(schema.users.id, userId))
  if (!user) throw new Error(`Unknown user ${userId}`)
  if (user.needsReauth) throw new ReauthRequiredError(userId)

  if (user.accessTokenExpiresAt.getTime() - now.getTime() > EXPIRY_MARGIN_MS) {
    return cipher.decrypt(user.accessTokenEnc)
  }

  // The browser's requests, the sync, the player watcher and the job runners can all find the
  // token stale at once: in this process they wait on one refresh.
  let inFlight = refreshing.get(db)
  if (!inFlight) refreshing.set(db, (inFlight = new Map()))
  let refresh = inFlight.get(userId)
  if (!refresh) {
    refresh = refreshToken(deps, userId, user.refreshTokenEnc, now).finally(() => inFlight.delete(userId))
    inFlight.set(userId, refresh)
  }
  return refresh
}

async function refreshToken(deps: AppDeps, userId: string, refreshTokenEnc: string, now: Date, retried = false): Promise<string> {
  const { db, cipher, spotify } = deps
  try {
    const tokens = await spotify.refreshAccessToken(await cipher.decrypt(refreshTokenEnc))
    await db
      .update(schema.users)
      .set({
        accessTokenEnc: await cipher.encrypt(tokens.accessToken),
        accessTokenExpiresAt: new Date(now.getTime() + tokens.expiresIn * 1000),
        // Spotify may rotate the refresh token. If it doesn't, keep the old one.
        ...(tokens.refreshToken && { refreshTokenEnc: await cipher.encrypt(tokens.refreshToken) }),
        ...(tokens.scope && { scope: tokens.scope }),
      })
      .where(eq(schema.users.id, userId))
    return tokens.accessToken
  } catch (error) {
    if (error instanceof SpotifyAuthError && error.code === 'invalid_grant') {
      // Only if the token Spotify turned down is still the stored one: another process may have
      // just refreshed and been given a new one, which makes this one stale but the user fine.
      const marked = await db
        .update(schema.users)
        .set({ needsReauth: true })
        .where(and(eq(schema.users.id, userId), eq(schema.users.refreshTokenEnc, refreshTokenEnc)))
        .returning({ id: schema.users.id })
      if (!marked.length && !retried) {
        const [user] = await db.select().from(schema.users).where(eq(schema.users.id, userId))
        if (user && !user.needsReauth) {
          if (user.accessTokenExpiresAt.getTime() - now.getTime() > EXPIRY_MARGIN_MS) return cipher.decrypt(user.accessTokenEnc)
          return refreshToken(deps, userId, user.refreshTokenEnc, now, true)
        }
      }
      throw new ReauthRequiredError(userId)
    }
    throw error
  }
}
