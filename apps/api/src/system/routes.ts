import { createRoute, z } from '@hono/zod-openapi'
import { requireUser } from '../auth/middleware.ts'
import type { AppDeps } from '../deps.ts'
import { jobStatus, retryJobs } from '../jobs/queue.ts'
import { createRouter, errorResponses, signedIn } from '../lib/openapi.ts'
import { IsoDateTime, jsonBody, jsonResponse } from '../lib/schemas.ts'
import { retryParked } from '../search/indexer.ts'
import { apiPauses, backgroundStatus, failedJobsFor, visibleJobs } from './background.ts'
import { syncAllUsers } from '../sync/all-users.ts'

const health = createRoute({
  method: 'get',
  path: '/system/health',
  tags: ['System'],
  operationId: 'getHealth',
  summary: 'Liveness check',
  responses: { 200: jsonResponse(z.object({ ok: z.literal(true) }), 'The API is up.'), ...errorResponses() },
})

const jobs = createRoute({
  method: 'get',
  path: '/system/jobs',
  tags: ['System'],
  operationId: 'getJobs',
  summary: "The user's queued Spotify lookups",
  description: 'Background catalog lookups still queued for this user, e.g. after an import.',
  security: signedIn,
  responses: {
    200: jsonResponse(
      z.object({
        pending: z.number().int().openapi({ description: 'Jobs waiting to run.' }),
        failing: z.number().int().openapi({ description: 'Of those, jobs that have failed at least once.' }),
      }),
      'Queue counts.',
    ),
    ...errorResponses('unauthorized'),
  },
})

const Lane = z.enum(['spotify', 'lastfm', 'musicbrainz']).openapi('JobLane', { description: 'An outside API: each has its own lane of jobs.' })
const PauseReason = z
  .enum(['retry_after', 'refused', 'breaker'])
  .openapi('PauseReason', { description: "A 429's Retry-After, a metadata API refusing us (403), or the lane's circuit breaker." })

const status = createRoute({
  method: 'get',
  path: '/system/status',
  tags: ['System'],
  operationId: 'getBackgroundStatus',
  summary: 'Background work at a glance',
  description:
    "Each API's lane of jobs (paused or not, its queue, its budget), the search outbox, this user's playlists with moves Spotify doesn't have yet, and who holds each background lease.",
  security: signedIn,
  responses: {
    200: jsonResponse(
      z
        .object({
          lanes: z.array(
            z.object({
              api: Lane,
              enabled: z.boolean().openapi({ description: "False when the API isn't configured (Last.fm without a key)." }),
              state: z.enum(['running', 'paused', 'breaker']),
              until: IsoDateTime.nullable().openapi({ description: 'When a pause ends.' }),
              reason: PauseReason.nullable(),
              failures: z
                .number()
                .int()
                .nullable()
                .openapi({ description: "Failures in a row, from the lane runner's breaker; null when another process runs the lane." }),
              due: z.number().int(),
              waiting: z.number().int().openapi({ description: 'Jobs scheduled for later (backing off, or reserved by a runner).' }),
              failed: z.number().int().openapi({ description: 'Dead-lettered jobs, for everyone.' }),
              oldestDue: IsoDateTime.nullable(),
              callsAvailable: z.number().int().openapi({ description: 'Calls the lane could make at once now (its token bucket).' }),
              callsPerDay: z.number().int(),
            }),
          ),
          search: z.object({
            engine: z.enum(['elasticsearch', 'postgres']),
            waiting: z.number().int().openapi({ description: 'Changes in the outbox, parked ones apart.' }),
            oldestDue: IsoDateTime.nullable(),
            parked: z.number().int().openapi({ description: 'Changes set aside after failing too often.' }),
            lastCheck: z
              .object({
                at: IsoDateTime,
                missing: z.number().int().openapi({ description: 'Documents the index lacked, queued to be built.' }),
                extra: z.number().int().openapi({ description: 'Documents left in the index, queued to be removed.' }),
              })
              .nullable()
              .openapi({ description: "The daily check of the index against Postgres; null before the first." }),
          }),
          playlists: z.array(
            z.object({
              id: z.string(),
              name: z.string(),
              unsent: z.number().int().openapi({ description: 'Moves not on Spotify yet.' }),
              failed: z.number().int().openapi({ description: 'Moves Spotify refused.' }),
              error: z.string().nullable(),
            }),
          ),
          leases: z.array(
            z.object({ name: z.string(), mine: z.boolean().openapi({ description: 'Held by the process answering.' }), expiresAt: IsoDateTime }),
          ),
        })
        .openapi('BackgroundStatus'),
      'Background work.',
    ),
    ...errorResponses('unauthorized'),
  },
})

const pauses = createRoute({
  method: 'get',
  path: '/system/pauses',
  tags: ['System'],
  operationId: 'getApiPauses',
  summary: 'APIs paused right now',
  description: 'Light enough to poll from every page.',
  security: signedIn,
  responses: {
    200: jsonResponse(
      z.object({ pauses: z.array(z.object({ api: Lane, until: IsoDateTime, reason: PauseReason.nullable() })) }),
      'Paused APIs.',
    ),
    ...errorResponses('unauthorized'),
  },
})

const failedJobs = createRoute({
  method: 'get',
  path: '/system/jobs/failed',
  tags: ['System'],
  operationId: 'listFailedJobs',
  summary: 'Jobs that failed too often',
  description:
    "Dead-lettered jobs this user may see: catalog lookups (shared by everyone) and the user's own episode, show and playlist jobs.",
  security: signedIn,
  request: { query: z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) }) },
  responses: {
    200: jsonResponse(
      z.object({
        jobs: z.array(
          z
            .object({
              id: z.number().int(),
              kind: z.string(),
              lane: Lane,
              label: z.string().openapi({ description: 'What it is about, from the catalog; the ref when unknown.' }),
              attempts: z.number().int(),
              lastError: z.string().nullable(),
              failedAt: IsoDateTime,
            })
            .openapi('FailedJob'),
        ),
      }),
      'Failed jobs, most recent first.',
    ),
    ...errorResponses('unauthorized', 'invalid_request'),
  },
})

const retry = createRoute({
  method: 'post',
  path: '/system/jobs/retry',
  tags: ['System'],
  operationId: 'retryFailedJobs',
  summary: 'Retry failed jobs',
  description: 'Revives the given failed jobs, or all this user may see: due now, their tries counted afresh.',
  security: signedIn,
  request: {
    body: jsonBody(z.union([z.object({ ids: z.array(z.number().int()).min(1).max(500) }), z.object({ all: z.literal(true) })])),
  },
  responses: {
    200: jsonResponse(z.object({ retried: z.number().int() }), 'How many were revived.'),
    ...errorResponses('unauthorized', 'invalid_request'),
  },
})

const retrySearch = createRoute({
  method: 'post',
  path: '/system/search/retry',
  tags: ['System'],
  operationId: 'retryParkedSearchChanges',
  summary: 'Retry parked search changes',
  description: 'Brings back changes the search indexer set aside after they failed too often.',
  security: signedIn,
  responses: {
    200: jsonResponse(z.object({ retried: z.number().int() }), 'How many were brought back.'),
    ...errorResponses('unauthorized'),
  },
})

const poll = createRoute({
  method: 'post',
  path: '/system/cron/poll',
  tags: ['System'],
  operationId: 'pollAllUsers',
  summary: "Sync every user's recent plays",
  description:
    'Called by a hosted scheduler (GitHub Actions, once deployed). Authenticates with ' +
    '`Authorization: Bearer <CRON_SECRET>`, not a user session.',
  security: [{ bearer: [] }],
  responses: {
    200: jsonResponse(
      z.object({
        users: z.array(
          z.union([
            z.object({ userId: z.string(), inserted: z.number().int() }),
            z.object({ userId: z.string(), error: z.enum(['reauth_required', 'failed']) }),
          ]),
        ),
        pausedUntil: IsoDateTime.nullable().openapi({
          description:
            "Spotify's Retry-After, when it stopped this round or kept it from starting (then `users` is empty and Spotify wasn't called).",
        }),
      }),
      'One result per connected user synced.',
    ),
    ...errorResponses('unauthorized', 'cron_disabled'),
  },
})

export function systemRoutes(deps: AppDeps) {
  const auth = requireUser(deps)

  return createRouter()
    .openapi(health, (c) => c.json({ ok: true as const }, 200))
    .openapi({ ...jobs, middleware: auth }, async (c) => c.json(await jobStatus(deps.db, c.var.user.id), 200))
    .openapi({ ...status, middleware: auth }, async (c) => c.json(await backgroundStatus(deps, c.var.user.id), 200))
    .openapi({ ...pauses, middleware: auth }, async (c) => c.json({ pauses: await apiPauses(deps) }, 200))
    .openapi({ ...failedJobs, middleware: auth }, async (c) =>
      c.json({ jobs: await failedJobsFor(deps.db, c.var.user.id, c.req.valid('query').limit) }, 200),
    )
    .openapi({ ...retry, middleware: auth }, async (c) => {
      const body = c.req.valid('json')
      const retried = await retryJobs(deps.db, 'ids' in body ? body.ids : {}, {
        now: deps.now?.() ?? new Date(),
        where: visibleJobs(c.var.user.id),
      })
      return c.json({ retried }, 200)
    })
    .openapi({ ...retrySearch, middleware: auth }, async (c) => c.json({ retried: await retryParked(deps.db) }, 200))
    .openapi(poll, async (c) => {
      if (!deps.cronSecret) return c.json({ error: 'cron_disabled' as const }, 503)
      if (!(await secretsMatch(c.req.header('Authorization') ?? '', `Bearer ${deps.cronSecret}`))) {
        return c.json({ error: 'unauthorized' as const }, 401)
      }
      const { users, pausedUntil } = await syncAllUsers(deps)
      return c.json({ users, pausedUntil: pausedUntil?.toISOString() ?? null }, 200)
    })
}

/** Constant-time comparison: hash both sides, then compare the fixed-length digests. */
async function secretsMatch(given: string, expected: string): Promise<boolean> {
  const digest = async (value: string) =>
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)))
  const [a, b] = await Promise.all([digest(given), digest(expected)])
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!
  return diff === 0
}
