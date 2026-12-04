import type { Api } from './budget.ts'

const MINUTE = 60_000

/** Failures in a row that trip a lane's breaker. */
export const TRIP_AFTER = 5
/** The first trip's pause; each trip after it without a success in between doubles it, up to `MAX_PAUSE_MS`. */
const FIRST_PAUSE_MS = 5 * MINUTE
const MAX_PAUSE_MS = 60 * MINUTE

/**
 * A circuit breaker for one lane: an API that fails every job (down, or answering 500s) is left
 * alone for a while instead of being asked about each job in turn. It counts failures in a row
 * that say something about the API: not a 404/400 (an answer about one item), a 429 or a
 * metadata 403 (those pause the lane already), or a user who has to reconnect. Kept in memory by
 * the runner holding the lane's lease: only one process runs a lane, and a restart starting
 * afresh costs at most `TRIP_AFTER` calls. The pause itself is recorded with `pauseApi()`, so
 * every process honours it.
 */
export class Breaker {
  /** Failures since the last success or trip. */
  private failures_ = 0
  /** Trips since the last success: how long the next pause is. */
  private trips = 0
  /** Failures since the last success, trips or not. */
  private streak = 0

  private readonly tripAfter: number

  // No parameter property: Node runs this file with its types stripped.
  constructor(tripAfter = TRIP_AFTER) {
    this.tripAfter = tripAfter
  }

  /** Failures in a row since the API last answered. */
  get failures(): number {
    return this.streak
  }

  /** The API answered: start counting again. */
  success(): void {
    this.failures_ = 0
    this.trips = 0
    this.streak = 0
  }

  /** Counts a failure; returns how long to pause the lane when this one trips the breaker. */
  failure(): number | null {
    this.streak++
    if (++this.failures_ < this.tripAfter) return null
    this.failures_ = 0
    this.trips++
    return Math.min(FIRST_PAUSE_MS * 2 ** (this.trips - 1), MAX_PAUSE_MS)
  }
}

/**
 * This process's lane breakers, for the Background work page: a lane's runner registers its
 * breaker while it runs, and `holding()` says whether it has the lane's lease (otherwise another
 * process runs the lane, and its count is that process's).
 */
export const laneBreakers = new Map<Api, { breaker: Breaker; holding: () => boolean }>()
