import { createRoute, z } from '@hono/zod-openapi'
import { schema } from '@replay-crate/db'
import { SpotifyApiError } from '@replay-crate/spotify'
import { eq } from 'drizzle-orm'
import type { Context } from 'hono'
import { missingScopes } from '../auth/me.ts'
import { requireUser } from '../auth/middleware.ts'
import type { AppDeps } from '../deps.ts'
import { createRouter, errorResponses, signedIn, type ErrorCode } from '../lib/openapi.ts'
import { jsonBody, jsonResponse } from '../lib/schemas.ts'
import { getAccessToken } from '../spotify/access-token.ts'
import { spotifyErrorResponse } from '../spotify/errors.ts'
import { recordObservation } from '../podcasts/listens.ts'
import { upsertCatalog } from '../sync/catalog.ts'
import { forgetDevice, rememberDevices, rememberedDevices } from './devices.ts'
import { playFromQueue } from './play-from-queue.ts'
import { moveInUpNext, upNextInPlaylist } from './queue-moves.ts'
import { PlaylistNotEditableError } from '../playlists/manage.ts'
import { ITEM_URI, playItem, type PlayItemResult } from './play-item.ts'
import { ListedDevice, Playback, Queue, lookupsFor, toItem, toListedDevice, toPlayback, toRememberedDevice } from './present.ts'

/** Scopes the player needs; users who connected before it existed lack them. */
const PLAYER_SCOPES = ['user-read-playback-state', 'user-read-currently-playing', 'user-modify-playback-state']

const deviceId = z.string().min(1).optional().openapi({ description: 'The device to act on. Defaults to the active one.' })

/** What a player call can fail with (see playerErrorResponse). */
const PLAYER_ERRORS = [
  'unauthorized',
  'forbidden',
  'not_found',
  'reauth_required',
  'rate_limited',
  'no_active_device',
  'premium_required',
  'missing_scopes',
  'command_refused',
] as const
const readErrors = errorResponses(...PLAYER_ERRORS)

const read = <const P extends string, S extends z.ZodType>(path: P, operationId: string, summary: string, response: S, description?: string) =>
  createRoute({
    method: 'get',
    path,
    tags: ['Player'],
    operationId,
    summary,
    description,
    security: signedIn,
    responses: { 200: jsonResponse(response, summary), ...readErrors },
  })

/** A playback command: a JSON body, 204 once Spotify has passed it to the device. */
const command = <const M extends 'put' | 'post', const P extends string, B extends z.ZodObject, const X extends Exclude<ErrorCode, 'internal_error'> = never>(
  method: M,
  path: P,
  operationId: string,
  summary: string,
  body: B,
  description?: string,
  extraErrors: X[] = [],
) =>
  createRoute({
    method,
    path,
    tags: ['Player'],
    operationId,
    summary,
    description,
    security: signedIn,
    request: { body: jsonBody(body) },
    responses: { 204: { description: 'Sent to the device.' }, ...errorResponses<'invalid_request' | (typeof PLAYER_ERRORS)[number] | X>('invalid_request', ...PLAYER_ERRORS, ...extraErrors) },
  })

const getPlayback = read(
  '/player',
  'getPlayback',
  'What is playing',
  z.object({ playback: Playback.nullable().openapi({ description: 'Null when no device is active.' }) }),
  "The active device, the item and how far in, shuffle and repeat. The item's track is added to the catalog, so it can be linked and rated.",
)
const getQueue = read('/player/queue', 'getPlayerQueue', 'Up next', Queue)
const getDevices = read(
  '/player/devices',
  'getPlayerDevices',
  'Devices you can play on',
  z.object({ devices: z.array(ListedDevice) }),
  'The devices Spotify lists now (`isAvailable`), then the others you have played on, most recent first.',
)
const forget = createRoute({
  method: 'delete',
  path: '/player/devices/{id}',
  tags: ['Player'],
  operationId: 'forgetPlayerDevice',
  summary: 'Forget a device',
  description: "Takes a device you played on before off the list, until it's seen again.",
  security: signedIn,
  request: { params: z.object({ id: z.coerce.number().int().positive().openapi({ description: "The device's `rememberedId`." }) }) },
  responses: { 204: { description: 'Forgotten.' }, ...errorResponses('invalid_request', 'unauthorized', 'not_found') },
})

const play = command(
  'put',
  '/player/play',
  'play',
  'Play or resume',
  z
    .object({
      deviceId,
      item: z.string().regex(ITEM_URI).optional().openapi({
        description:
          "One track or episode, played from a context so Up next is the rest of it: a track from its album, or the playlist it was last played from (the user's `playTracksFrom` setting); an episode from its show. Answers once the device is playing it.",
        example: 'spotify:track:4uLU6hMCjMI75M1A2tKUQC',
      }),
      uris: z.array(z.string()).min(1).max(100).optional().openapi({ description: 'Tracks to play, as spotify:track: URIs.' }),
      contextUri: z.string().optional().openapi({ description: 'An album, playlist or artist to play.', example: 'spotify:playlist:37i9dQZF1DXcBWIGoYBM5M' }),
      offset: z
        .union([z.object({ position: z.number().int().min(0) }), z.object({ uri: z.string() })])
        .optional()
        .openapi({ description: 'Where in `uris` or the context to start.' }),
      positionMs: z.number().int().min(0).optional(),
    })
    .refine((body) => !body.item || (!body.uris && !body.contextUri && !body.offset), {
      path: ['item'],
      message: '`item` plays on its own: leave out `uris`, `contextUri` and `offset`.',
    }),
  'With `item`, `uris` or `contextUri`, starts playing them; with none, resumes what was paused. Prefer `item` for a single track or episode: Spotify\'s iPhone app ignores a bare URI played with `uris`.',
  ['not_started'],
)
const pause = command('put', '/player/pause', 'pause', 'Pause', z.object({ deviceId }))
const next = command('post', '/player/next', 'skipToNext', 'Skip to the next item', z.object({ deviceId }))
const previous = command(
  'post',
  '/player/previous',
  'skipToPrevious',
  'Go back',
  z.object({ deviceId }),
  'To the previous item, or to the start of this one once a few seconds in.',
)
const seek = command('put', '/player/seek', 'seek', 'Seek', z.object({ deviceId, positionMs: z.number().int().min(0) }))
const repeat = command('put', '/player/repeat', 'setRepeat', 'Set repeat', z.object({ deviceId, state: z.enum(['off', 'track', 'context']) }))
const shuffle = command('put', '/player/shuffle', 'setShuffle', 'Turn shuffle on or off', z.object({ deviceId, on: z.boolean() }))
const volume = command(
  'put',
  '/player/volume',
  'setVolume',
  'Set the volume',
  z.object({ deviceId, percent: z.number().int().min(0).max(100) }),
  'Devices with `supportsVolume: false` refuse (command_refused, VOLUME_CONTROL_DISALLOW).',
)
const enqueue = command(
  'post',
  '/player/queue',
  'addToQueue',
  'Add to the queue',
  z.object({ deviceId, uri: z.string().openapi({ description: 'A spotify:track: or spotify:episode: URI.' }) }),
)
const playQueued = command(
  'post',
  '/player/queue/play',
  'playFromQueue',
  'Play an item from Up next',
  z.object({
    deviceId,
    uri: z.string().regex(ITEM_URI).openapi({ description: 'The track or episode.', example: 'spotify:track:4uLU6hMCjMI75M1A2tKUQC' }),
    index: z.number().int().min(0).openapi({ description: "Where it is in Up next (the queue's `queue`), counting from 0." }),
  }),
  "Gets there without a bare URI (which Spotify's iPhone app ignores): an item of the playing album, or of a playlist whose contents Replay Crate keeps, plays from that context when shuffle is off, keeping the user's queue; anything else is skipped to, keeping Up next as it was. Answers once the device is playing it (not_started when it doesn't show there in time); not_found when it has left Up next.",
  ['not_started'],
)
const moveQueued = command(
  'post',
  '/player/queue/move',
  'moveInUpNext',
  'Move an item in Up next',
  z.object({
    uri: z.string().regex(ITEM_URI).openapi({ description: 'The track or episode.', example: 'spotify:track:4uLU6hMCjMI75M1A2tKUQC' }),
    index: z.number().int().min(0).openapi({ description: 'Where it is in Up next, counting from 0.' }),
    toIndex: z.number().int().min(0).openapi({ description: 'Where it goes: the place of the item it lands on.' }),
  }),
  "Spotify can't reorder its queue, so this moves the item in the playing playlist (the queue's `playlist`), which Spotify's player follows: saved in Replay Crate at once and sent to Spotify straight away, or by a job if Spotify can't take it now (the playlist's `unsentMoves`). not_found when Up next has changed or either item isn't the playlist's.",
)
const transfer = command(
  'put',
  '/player/device',
  'transferPlayback',
  'Move playback to a device',
  z.object({
    deviceId: z.string().min(1),
    play: z.boolean().optional().openapi({ description: 'Start playing there; otherwise keep the current state.' }),
  }),
  "Spotify only reaches devices it lists now: one played on before (`isAvailable: false`) fails with not_found until it has Spotify open. A waking device can be refused the same way at first, so try again before giving up.",
)

/** Maps what Spotify's player can refuse to our error codes; null for anything else. */
function playerErrorResponse(c: Context, error: unknown) {
  if (error instanceof SpotifyApiError) {
    if (error.reason === 'NO_ACTIVE_DEVICE') return c.json({ error: 'no_active_device' as const }, 409)
    if (error.reason === 'PREMIUM_REQUIRED') return c.json({ error: 'premium_required' as const }, 403)
    if (error.status === 403 && error.reason && error.reason !== 'UNKNOWN') {
      return c.json({ error: 'command_refused' as const, reason: error.reason }, 403)
    }
  }
  return spotifyErrorResponse(c, error)
}

export function playerRoutes(deps: AppDeps) {
  const { db, spotify } = deps
  const auth = requireUser(deps)
  const now = deps.now ?? (() => new Date())

  /**
   * Runs a Spotify call as the signed-in user: checks they granted the player scopes, gets a
   * fresh token, and turns Spotify's refusals into error responses.
   */
  async function withSpotify<T>(c: Context<{ Variables: { user: typeof schema.users.$inferSelect } }>, run: (token: string) => Promise<T>) {
    const user = c.var.user
    const scopes = missingScopes(user.scope).filter((scope) => PLAYER_SCOPES.includes(scope))
    if (scopes.length) return { response: c.json({ error: 'missing_scopes' as const, scopes }, 403) }
    try {
      return { value: await run(await getAccessToken(deps, user.id)) }
    } catch (error) {
      const response = playerErrorResponse(c, error)
      if (response) return { response }
      throw error
    }
  }

  return (
    createRouter()
      .openapi({ ...getPlayback, middleware: auth }, async (c) => {
        const result = await withSpotify(c, (token) => spotify.getPlaybackState(token))
        if (result.response) return result.response
        const state = result.value
        // Episode listens come from looking at the player (Spotify's history leaves them out). Also a side job.
        await recordObservation(db, c.var.user.id, state, now()).catch((error: unknown) =>
          console.error('[player] recording an episode listen failed:', error),
        )
        if (!state) return c.json({ playback: null }, 200)
        // Remembering the device is a side job: it mustn't fail the poll everything else relies on.
        await rememberDevices(db, c.var.user.id, [state.device], now()).catch((error: unknown) =>
          console.error('[player] remembering the active device failed:', error),
        )

        // New tracks join the catalog so the app can link and rate what's playing.
        const item = state.item
        if (item?.type === 'track' && item.id && !item.is_local) {
          const [known] = await db.select({ id: schema.tracks.id }).from(schema.tracks).where(eq(schema.tracks.id, item.id))
          if (!known) await upsertCatalog(db, [item])
        }
        return c.json({ playback: await toPlayback(db, c.var.user.id, state) }, 200)
      })

      .openapi({ ...getQueue, middleware: auth }, async (c) => {
        const userId = c.var.user.id
        // Playback says whether a playlist of the user's plays in order, so its part of Up next can move.
        const result = await withSpotify(c, async (token) => {
          const [state, found] = await Promise.all([spotify.getPlaybackState(token), spotify.getQueue(token)])
          return { ...found, playlist: await upNextInPlaylist(db, userId, state, found.queue) }
        })
        if (result.response) return result.response
        const { currently_playing, queue, playlist } = result.value
        const lookups = await lookupsFor(db, c.var.user.id, [...(currently_playing ? [currently_playing] : []), ...queue])
        return c.json(
          {
            currentlyPlaying: currently_playing ? toItem(currently_playing, lookups) : null,
            queue: queue.map((item) => toItem(item, lookups)),
            playlist,
          },
          200,
        )
      })

      .openapi({ ...getDevices, middleware: auth }, async (c) => {
        const result = await withSpotify(c, (token) => spotify.getDevices(token))
        if (result.response) return result.response
        const userId = c.var.user.id
        // A poll recording the same device at the same moment can win a race for its id; a second
        // pass sees its row.
        const listed = await rememberDevices(db, userId, result.value, now()).catch(() =>
          rememberDevices(db, userId, result.value, now()),
        )
        const available = new Set(listed.map((row) => row.id))
        const others = (await rememberedDevices(db, userId)).filter((row) => !available.has(row.id))
        return c.json(
          { devices: [...result.value.map((device, i) => toListedDevice(device, listed[i]!)), ...others.map(toRememberedDevice)] },
          200,
        )
      })
      .openapi({ ...forget, middleware: auth }, async (c) => {
        const forgotten = await forgetDevice(db, c.var.user.id, c.req.valid('param').id)
        return forgotten ? c.body(null, 204) : c.json({ error: 'not_found' as const }, 404)
      })

      .openapi({ ...play, middleware: auth }, async (c) => {
        const { deviceId: target, item, ...request } = c.req.valid('json')
        const result = await withSpotify(c, (token) =>
          item
            ? playItem(deps, token, { uri: item, user: c.var.user, positionMs: request.positionMs, deviceId: target })
            : spotify.play(token, { ...request, deviceId: target }).then((): PlayItemResult => ({ started: true })),
        )
        if (result.response) return result.response
        if (!result.value.started) return c.json({ error: 'not_started' as const, device: result.value.device }, 409)
        return c.body(null, 204)
      })
      .openapi({ ...pause, middleware: auth }, async (c) => {
        const result = await withSpotify(c, (token) => spotify.pause(token, c.req.valid('json')))
        return result.response ?? c.body(null, 204)
      })
      .openapi({ ...next, middleware: auth }, async (c) => {
        const result = await withSpotify(c, (token) => spotify.skipToNext(token, c.req.valid('json')))
        return result.response ?? c.body(null, 204)
      })
      .openapi({ ...previous, middleware: auth }, async (c) => {
        const result = await withSpotify(c, (token) => spotify.skipToPrevious(token, c.req.valid('json')))
        return result.response ?? c.body(null, 204)
      })
      .openapi({ ...seek, middleware: auth }, async (c) => {
        const { positionMs, ...target } = c.req.valid('json')
        const result = await withSpotify(c, (token) => spotify.seek(token, positionMs, target))
        return result.response ?? c.body(null, 204)
      })
      .openapi({ ...repeat, middleware: auth }, async (c) => {
        const { state, ...target } = c.req.valid('json')
        const result = await withSpotify(c, (token) => spotify.setRepeat(token, state, target))
        return result.response ?? c.body(null, 204)
      })
      .openapi({ ...shuffle, middleware: auth }, async (c) => {
        const { on, ...target } = c.req.valid('json')
        const result = await withSpotify(c, (token) => spotify.setShuffle(token, on, target))
        return result.response ?? c.body(null, 204)
      })
      .openapi({ ...volume, middleware: auth }, async (c) => {
        const { percent, ...target } = c.req.valid('json')
        const result = await withSpotify(c, (token) => spotify.setVolume(token, percent, target))
        return result.response ?? c.body(null, 204)
      })
      .openapi({ ...enqueue, middleware: auth }, async (c) => {
        const { uri, ...target } = c.req.valid('json')
        const result = await withSpotify(c, (token) => spotify.addToQueue(token, uri, target))
        return result.response ?? c.body(null, 204)
      })
      .openapi({ ...moveQueued, middleware: auth }, async (c) => {
        const userId = c.var.user.id
        const result = await withSpotify(c, async (token) => {
          try {
            return await moveInUpNext(deps, userId, token, c.req.valid('json'))
          } catch (error) {
            if (error instanceof PlaylistNotEditableError) return 'missing' as const
            throw error
          }
        })
        if (result.response) return result.response
        if (result.value === 'missing') return c.json({ error: 'not_found' as const }, 404)
        return c.body(null, 204)
      })
      .openapi({ ...playQueued, middleware: auth }, async (c) => {
        const { deviceId: target, uri, index } = c.req.valid('json')
        const result = await withSpotify(c, (token) => playFromQueue(deps, token, { uri, index, deviceId: target }))
        if (result.response) return result.response
        if ('missing' in result.value) return c.json({ error: 'not_found' as const }, 404)
        if (!result.value.started) return c.json({ error: 'not_started' as const, device: result.value.device }, 409)
        return c.body(null, 204)
      })
      .openapi({ ...transfer, middleware: auth }, async (c) => {
        const { deviceId: target, play: start } = c.req.valid('json')
        const result = await withSpotify(c, (token) => spotify.transferPlayback(token, target, { play: start }).catch((error: unknown) => {
          // A waking speaker is refused like this too (the web app tries again): keep what Spotify said.
          if (error instanceof SpotifyApiError && error.status === 404) {
            console.warn(`[player] transfer to ${target} refused (${error.reason ?? 'no reason'}): ${error.message}`)
          }
          throw error
        }),
        )
        return result.response ?? c.body(null, 204)
      })
  )
}
