import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // A file's first test database migrates a new in-process Postgres (seconds of CPU), and with
    // every package's tests running at once under turbo that can take past the default 5s and 10s.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
})
