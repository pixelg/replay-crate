import type { AppDeps } from '../deps.ts'
import { enqueueGenreLookups } from '../genres/jobs.ts'
import { Breaker, laneBreakers } from './breaker.ts'
import type { Api, CallBudget } from './budget.ts'
import { leaseKeeper, PROCESS_ID } from './lease.ts'
import { LANES, runJobs } from './queue.ts'

type Logger = Pick<Console, 'info' | 'error'>

/** Only the process holding this lease runs Spotify jobs; see `workerLeases`. */
export const JOBS_LEASE = 'jobs'
/** Each API's jobs have their own lease (`jobs` for Spotify, as before lanes), so one lane's pause holds up no other. */
const leaseFor = (api: Api) => (api === 'spotify' ? JOBS_LEASE : `jobs:${api}`)
const NAMES: Record<Api, string> = { spotify: 'Spotify', lastfm: 'Last.fm', musicbrainz: 'MusicBrainz' }
/** How long a held lease lasts without renewal; a closed process's lease lapses after this. */
const LEASE_MS = 60_000
/** The holder renews at least this often, even while idle or rate-limited. */
const RENEW_MS = 20_000

type RunnerOptions = {
  idleMs?: number
  busyPauseMs?: number
  holder?: string
  budget?: CallBudget
  log?: Logger
  /** Runs before each round, e.g. to queue more work (the genre sweep). */
  beforeRun?: () => Promise<unknown>
}

/**
 * Keeps one API's lane of the job queue moving while the API runs: back-to-back batches while
 * there's a backlog (an import can queue thousands of tracks), a slow poll when it's empty, and
 * the API's Retry-After when rate-limited. Only one process runs a lane at a time: with
 * `pnpm dev` and the serve service both up, the other stands by and takes over if this one
 * stops. Returns a function that stops it and resolves once the lease is handed on.
 */
export function startJobRunner(
  deps: AppDeps,
  {
    api = 'spotify',
    idleMs = 60_000,
    busyPauseMs = 2_000,
    holder = PROCESS_ID,
    budget = LANES[api].budget,
    log = console,
    beforeRun,
  }: RunnerOptions & { api?: Api } = {},
): () => Promise<void> {
  const lease = leaseKeeper(deps.db, leaseFor(api), holder)
  const tag = api === 'spotify' ? '[jobs]' : `[jobs:${api}]`
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let pausedUntil = 0
  let loggedPause = 0
  // In memory: only the lease holder runs the lane, and the trip it records is shared by `pauseApi()`.
  const breaker = new Breaker()
  const registered = { breaker, holding: () => lease.holding === true }
  laneBreakers.set(api, registered)

  async function loop() {
    let wait = idleMs
    try {
      const was = lease.holding
      const held = await lease.hold(LEASE_MS, deps.now?.())
      if (!stopped && held !== was) log.info(held ? `${tag} running background jobs` : `${tag} another process runs background jobs; standing by`)
      if (held && Date.now() >= pausedUntil) {
        await beforeRun?.()
        const result = await runJobs(deps, { api, budget, breaker })
        if (result.done || result.retrying || result.dropped || result.failed) {
          log.info(
            `${tag} ${result.done} done, ${result.retrying} retrying, ${result.dropped} dropped, ${result.failed} failed, ${result.remaining} left`,
          )
        }
        // The API's Retry-After (recorded for every process), the breaker's pause, or the day's budget spent: wait it out.
        const until = result.rateLimitedUntil ?? result.budgetUntil
        if (until) {
          pausedUntil = until.getTime()
          if (result.rateLimitedUntil && loggedPause !== pausedUntil) {
            log.info(
              result.trippedUntil
                ? `${tag} ${NAMES[api]} keeps failing; pausing its jobs until ${result.trippedUntil.toISOString()}`
                : `${tag} ${NAMES[api]} asked us to wait until ${result.rateLimitedUntil.toISOString()}`,
            )
            loggedPause = pausedUntil
          }
        } else if (result.done > 0 && (result.remaining > 0 || beforeRun)) {
          // Work left, or maybe more for `beforeRun` to queue: go again soon.
          wait = busyPauseMs
        }
      }
      if (held) wait = Math.min(Math.max(wait, pausedUntil - Date.now()), RENEW_MS)
    } catch (error) {
      log.error(`${tag} run failed`, error)
    }
    if (!stopped) timer = setTimeout(loop, wait)
  }

  timer = setTimeout(loop, busyPauseMs)
  return () => {
    stopped = true
    clearTimeout(timer)
    if (laneBreakers.get(api) === registered) laneBreakers.delete(api)
    return lease.release()
  }
}

/**
 * Starts a runner per API: Spotify's always, and the genre lanes when their gateway is there
 * (Last.fm needs an API key). The first genre lane tops the queue up with artists that need
 * genres before each round. Returns a function that stops them all and resolves once their leases are handed on.
 */
export function startJobRunners(
  deps: AppDeps,
  { spotifyBudget, ...options }: Omit<RunnerOptions, 'budget' | 'beforeRun'> & { spotifyBudget?: CallBudget } = {},
): () => Promise<void> {
  const sweep = () => enqueueGenreLookups(deps)
  const stops = [startJobRunner(deps, { ...options, api: 'spotify', budget: spotifyBudget })]
  if (deps.lastfm) stops.push(startJobRunner(deps, { ...options, api: 'lastfm', beforeRun: sweep }))
  if (deps.musicbrainz) stops.push(startJobRunner(deps, { ...options, api: 'musicbrainz', beforeRun: deps.lastfm ? undefined : sweep }))
  return async () => {
    await Promise.all(stops.map((stop) => stop()))
  }
}
