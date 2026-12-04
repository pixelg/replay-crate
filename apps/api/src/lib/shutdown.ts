type Logger = Pick<Console, 'info' | 'error'>
type SignalTarget = { on(signal: NodeJS.Signals, listener: (signal: NodeJS.Signals) => void): unknown }

/**
 * On SIGTERM or SIGINT, runs every step at once (stop the background loops, giving their leases up,
 * and close the HTTP server), then exits. A restarted process then takes the leases over straight
 * away instead of waiting for them to lapse. Steps are read when the signal comes, so ones added
 * after this call count. Shutdown never takes longer than `timeoutMs`, and a second signal exits
 * at once.
 */
export function exitGracefully(
  steps: ReadonlyArray<() => unknown>,
  {
    timeoutMs = 5_000,
    signals = ['SIGTERM', 'SIGINT'],
    target = process,
    exit = (code: number) => process.exit(code),
    log = console,
  }: {
    timeoutMs?: number
    signals?: NodeJS.Signals[]
    target?: SignalTarget
    exit?: (code: number) => void
    log?: Logger
  } = {},
): void {
  let stopping = false
  const onSignal = (signal: NodeJS.Signals) => {
    if (stopping) {
      log.info(`${signal} again: exiting now`)
      exit(1)
      return
    }
    stopping = true
    log.info(`${signal}: shutting down`)
    const timer = setTimeout(() => {
      log.error(`Shutdown took over ${timeoutMs} ms; exiting anyway`)
      exit(1)
    }, timeoutMs)
    void Promise.allSettled(steps.map(async (step) => step())).then((results) => {
      clearTimeout(timer)
      const failed = results.filter((result) => result.status === 'rejected')
      for (const result of failed) log.error('Shutdown step failed', result.reason)
      exit(failed.length ? 1 : 0)
    })
  }
  for (const signal of signals) target.on(signal, onSignal)
}

/** Stops `server` taking connections and resolves once the open ones have finished. */
export function closeServer(server: { close(callback: (error?: Error) => void): unknown }): Promise<void> {
  return new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
}
