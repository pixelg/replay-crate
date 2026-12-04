import preview from '#storybook/preview'
import { ApiError } from '@replay-crate/api-client'
import { notFound } from '@tanstack/react-router'
import { expect, within } from 'storybook/test'
import { retryIn } from '../lib/describe-error.ts'
import { LoginProblem } from '../lib/login-problem.ts'
import { ErrorPage } from './error-page.tsx'

const apiError = (status: number, code: string, extra: Partial<ConstructorParameters<typeof ApiError>[0]> = {}) =>
  new ApiError({ status, code, endpoint: 'GET /api/v1/history/plays', requestId: 'c0ffee42-7f1d', ...extra })

const meta = preview.meta({
  component: ErrorPage,
  args: { error: apiError(0, 'network_error'), fullScreen: true },
  parameters: { layout: 'fullscreen' },
})

/** Checks the page's heading, main action, and whether it's classed as an API or app error. */
function expectPage(title: string, action: string, source: 'api' | 'app') {
  return async ({ canvas }: { canvas: ReturnType<typeof within> }) => {
    await expect(canvas.getByRole('heading', { name: title })).toBeVisible()
    await expect(canvas.getByRole('button', { name: action })).toBeVisible()
    await expect(canvas.getByRole('alert')).toHaveAttribute('data-error-source', source)
  }
}

export const Offline = meta.story({
  play: expectPage("Can't reach Replay Crate", 'Try again', 'api'),
})

export const ServerError = meta.story({
  args: { error: apiError(500, 'internal_error') },
  play: async (context) => {
    await expectPage('Something went wrong on the server', 'Try again', 'api')(context)
    await expect(context.canvas.getByText('c0ffee42-7f1d')).toBeVisible()
  },
})

export const RateLimited = meta.story({
  args: { error: apiError(503, 'rate_limited', { retryAfter: 30 }) },
  play: async (context) => {
    await expectPage('Spotify needs a breather', 'Try again', 'api')(context)
    await expect(context.canvas.getByText(/in 30 seconds/)).toBeVisible()
  },
})

/** Spotify can ask a development-mode app to wait most of a day: that reads in hours, not seconds. */
export const RateLimitedForHours = meta.story({
  args: { error: apiError(503, 'rate_limited', { retryAfter: 70_000 }) },
  play: async (context) => {
    await expectPage('Spotify needs a breather', 'Try again', 'api')(context)
    await expect(context.canvas.getByText(/Try again in about 19 hours\./)).toBeVisible()
  },
})

export const RateLimitedForMinutes = meta.story({
  args: { error: apiError(429, 'rate_limited', { retryAfter: 720 }) },
  play: async (context) => {
    await expect(context.canvas.getByText(/Try again in 12 minutes\./)).toBeVisible()
    // Every length reads in the unit that suits it.
    await expect(
      [1, 45, 89, 90, 3_599, 5_399, 5_400, 70_000].map(retryIn),
    ).toEqual(['in 1 second', 'in 45 seconds', 'in 89 seconds', 'in 2 minutes', 'in 60 minutes', 'in 90 minutes', 'in about 2 hours', 'in about 19 hours'])
  },
})

export const SignedOut = meta.story({
  args: { error: apiError(401, 'unauthorized') },
  play: expectPage("You've been signed out", 'Sign in again', 'api'),
})

export const SpotifyAccessExpired = meta.story({
  args: { error: apiError(409, 'reauth_required') },
  play: expectPage('Spotify access expired', 'Reconnect Spotify', 'api'),
})

export const NoActiveDevice = meta.story({
  args: { error: apiError(409, 'no_active_device', { endpoint: 'PUT /api/v1/player/play' }) },
  play: expectPage('No Spotify device is active', 'Try again', 'api'),
})

export const PremiumRequired = meta.story({
  args: { error: apiError(403, 'premium_required', { endpoint: 'GET /api/v1/player' }) },
  play: expectPage('Spotify Premium needed', 'Go to History', 'api'),
})

export const PlayerNeedsPermissions = meta.story({
  args: { error: apiError(403, 'missing_scopes', { endpoint: 'GET /api/v1/player' }) },
  play: expectPage('Reconnect Spotify for playback', 'Reconnect Spotify', 'api'),
})

export const CommandRefused = meta.story({
  args: { error: apiError(403, 'command_refused', { endpoint: 'PUT /api/v1/player/volume', reason: 'VOLUME_CONTROL_DISALLOW' }) },
  play: async (context) => {
    await expectPage("Spotify couldn't do that", 'Try again', 'api')(context)
    await expect(context.canvas.getByText("This device doesn't let apps change its volume.")).toBeVisible()
  },
})

export const LoginFailed = meta.story({
  args: { error: new LoginProblem('You cancelled the Spotify login.') },
  play: expectPage("Couldn't connect Spotify", 'Reconnect Spotify', 'app'),
})

export const PageNotFound = meta.story({
  args: { error: notFound() },
  play: expectPage('Page not found', 'Go to History', 'app'),
})

export const AppBug = meta.story({
  args: { error: new TypeError("Cannot read properties of undefined (reading 'map')") },
  play: expectPage('Something broke in the app', 'Reload the page', 'app'),
})

export const InsideThePage = meta.story({
  args: { error: apiError(500, 'internal_error'), fullScreen: false },
  parameters: { layout: 'padded' },
})
