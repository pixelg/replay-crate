import { availableParallelism } from 'node:os'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // Each test starts its own in-process Postgres (PGlite), which costs far more with many side by
    // side: on 24 cores, Vitest's default of 23 workers takes twice as long as 8 to 12, with a
    // third more CPU than 8 even at 16, and starves the other packages' tests under turbo.
    maxWorkers: Math.min(8, Math.max(1, availableParallelism() - 1)),
    // A file's first test database also migrates the copy the rest start from (seconds of CPU),
    // and with every package's tests running at once that can queue past the default 5s and 10s.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
})
