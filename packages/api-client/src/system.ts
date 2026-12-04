import { queryOptions } from '@tanstack/react-query'
import type { InferResponseType } from 'hono/client'
import { expectOk, send } from './errors.ts'
import type { ApiClient } from './index.ts'

// Background work: the job lanes, the search outbox, playlist moves and leases. Query keys start
// with `['system']`, so invalidating that refreshes the page and the pause pill together.

export type BackgroundStatus = InferResponseType<ApiClient['system']['status']['$get'], 200>
export type LaneStatus = BackgroundStatus['lanes'][number]
export type ApiLane = LaneStatus['api']
export type ApiPause = InferResponseType<ApiClient['system']['pauses']['$get'], 200>['pauses'][number]
export type FailedJob = InferResponseType<ApiClient['system']['jobs']['failed']['$get'], 200>['jobs'][number]

/** Everything the Background work page shows; refetched every 15 s while it's open. */
export const backgroundStatusQueryOptions = (api: ApiClient) =>
  queryOptions({
    queryKey: ['system', 'status'],
    queryFn: async (): Promise<BackgroundStatus> => {
      const endpoint = 'GET /api/v1/system/status'
      return expectOk(await send(endpoint, () => api.system.status.$get()), endpoint)
    },
    refetchInterval: 15_000,
  })

/** The APIs paused right now: light, for the pill on every page. */
export const apiPausesQueryOptions = (api: ApiClient) =>
  queryOptions({
    queryKey: ['system', 'pauses'],
    queryFn: async (): Promise<ApiPause[]> => {
      const endpoint = 'GET /api/v1/system/pauses'
      return (await expectOk(await send(endpoint, () => api.system.pauses.$get()), endpoint)).pauses
    },
    refetchInterval: 60_000,
    staleTime: 30_000,
  })

/** Jobs that failed too often, as this user may see them. */
export const failedJobsQueryOptions = (api: ApiClient, limit = 50) =>
  queryOptions({
    queryKey: ['system', 'failed-jobs', limit],
    queryFn: async (): Promise<FailedJob[]> => {
      const endpoint = 'GET /api/v1/system/jobs/failed'
      return (await expectOk(await send(endpoint, () => api.system.jobs.failed.$get({ query: { limit: String(limit) } })), endpoint))
        .jobs
    },
    refetchInterval: 15_000,
  })

/** Revives failed jobs, by id or all the user can see; returns how many. */
export async function retryFailedJobs(api: ApiClient, which: { ids: number[] } | { all: true }): Promise<number> {
  const endpoint = 'POST /api/v1/system/jobs/retry'
  return (await expectOk(await send(endpoint, () => api.system.jobs.retry.$post({ json: which })), endpoint)).retried
}

/** Brings back search changes the indexer set aside; returns how many. */
export async function retryParkedSearchChanges(api: ApiClient): Promise<number> {
  const endpoint = 'POST /api/v1/system/search/retry'
  return (await expectOk(await send(endpoint, () => api.system.search.retry.$post()), endpoint)).retried
}
