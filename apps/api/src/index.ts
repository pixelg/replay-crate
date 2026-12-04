import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net'
import { serve } from '@hono/node-server'
import { createDb } from '@replay-crate/db'
import { ENV } from 'varlock/env'
import { createTokenCipher } from './lib/crypto.ts'
import { closeServer, exitGracefully } from './lib/shutdown.ts'
import { createServer } from './server.ts'
import { createSpotifyGateway } from './spotify/gateway.ts'
import { safeBudget } from './jobs/budget.ts'
import { startJobRunners } from './jobs/runner.ts'
import { createLastfmGateway, createMusicBrainzGateway } from './genres/gateway.ts'
import { startSyncScheduler } from './sync/scheduler.ts'
import { startPlayerWatch } from './podcasts/watch.ts'
import { enqueueEverything, startSearchIndexer } from './search/indexer.ts'
import { createAnalytics, createSearchIndex, isElastic } from './search/engine.ts'
import { startSearchReconcile } from './search/reconcile.ts'

// Node tries a host's addresses in turn, giving each 250 ms to connect. With no IPv6 route, one
// slow IPv4 connect then fails the whole request (`fetch failed`, ETIMEDOUT), so give it longer.
setDefaultAutoSelectFamilyAttemptTimeout(2_000)

const db = createDb(ENV.DATABASE_URL)
// A missing setting (a `pnpm dev` that reloaded after the schema gained it) falls back to the default.
const budget = safeBudget({ perDay: ENV.JOB_CALLS_PER_DAY, burst: 200 })
const deps = {
  db,
  jobBudget: budget,
  cipher: await createTokenCipher(ENV.TOKEN_ENCRYPTION_KEY),
  spotify: createSpotifyGateway(ENV.SPOTIFY_CLIENT_ID),
  redirectUri: ENV.SPOTIFY_REDIRECT_URI,
  cronSecret: ENV.CRON_SECRET,
  search: createSearchIndex(db, { elasticsearchUrl: ENV.ELASTICSEARCH_URL }),
  analytics: createAnalytics({ elasticsearchUrl: ENV.ELASTICSEARCH_URL }),
  lastfm: createLastfmGateway(ENV.LASTFM_API_KEY),
  musicbrainz: createMusicBrainzGateway(ENV.MUSICBRAINZ_USER_AGENT),
}

const server = createServer(deps, { webDistDir: ENV.WEB_DIST_DIR })

const http = serve({ fetch: server.fetch, hostname: '127.0.0.1', port: ENV.API_PORT }, (info) => {
  const serving = ENV.WEB_DIST_DIR ? `app + API from ${ENV.WEB_DIST_DIR}` : 'API'
  console.log(`Replay Crate ${serving} on http://${info.address}:${info.port}`)
})

// On SIGTERM (systemctl restart, `pnpm dev` reloading) or Ctrl-C: stop the background work and give
// its leases up, so the next process takes over at once rather than when they lapse.
const shutdownSteps: Array<() => Promise<void>> = [() => closeServer(http)]
exitGracefully(shutdownSteps)

if (ENV.SYNC_INTERVAL_MINUTES > 0) {
  shutdownSteps.push(startSyncScheduler(deps, { intervalMs: ENV.SYNC_INTERVAL_MINUTES * 60_000 }))
  console.log(`Syncing recently played every ${ENV.SYNC_INTERVAL_MINUTES} minutes`)
}
// Podcast episodes never show up in recently played: watch the players for them. A `pnpm dev`
// that reloaded after the schema gained the setting has none, so it falls back to the default.
const watchSeconds = ENV.PLAYER_WATCH_SECONDS ?? 120
if (watchSeconds > 0) {
  shutdownSteps.push(startPlayerWatch(deps, { intervalMs: watchSeconds * 1000 }))
  console.log(`Watching players for podcast episodes every ${watchSeconds} seconds`)
}

// Background lookups, one at a time per API: Spotify (e.g. tracks named in an import) within a
// daily budget, and artists' genres from Last.fm and MusicBrainz.
shutdownSteps.push(startJobRunners(deps, { spotifyBudget: budget }))
console.log(`Background Spotify calls: up to ${budget.perDay} a day, ${budget.burst} at once`)
console.log(`Genres: ${deps.lastfm ? 'Last.fm, then MusicBrainz' : 'MusicBrainz (set LASTFM_API_KEY to try Last.fm first)'}`)
// Keeps the search index in step with what syncs and imports write.
if (isElastic(deps.search)) {
  try {
    const { created, stale, rebuilding } = await deps.search.ensureIndex()
    const { playsCreated } = (await deps.analytics?.ensureIndices()) ?? { playsCreated: false }
    // A brand-new index starts empty: queue the whole library for the indexer.
    if (created || playsCreated) {
      console.log(`Search: new Elasticsearch indices; indexing ${await enqueueEverything(deps)} documents`)
    }
    if (stale) console.warn('Search: the Elasticsearch index layout changed; run `pnpm search:reindex` to rebuild it')
    if (rebuilding) {
      console.warn(
        "Search: a rebuild of the Elasticsearch index is under way or didn't finish; changes go to the new index " +
          "until it's swapped in. If no `pnpm search:reindex` is running, run it again.",
      )
    }
  } catch (error) {
    console.error(`Search: Elasticsearch at ${ENV.ELASTICSEARCH_URL} isn't answering (\`pnpm search:up\`?)`, error)
  }
}
console.log(`Search: ${deps.search.engine}`)
shutdownSteps.push(startSearchIndexer(deps))
// Once a day, anything the index and Postgres disagree on is queued again.
shutdownSteps.push(startSearchReconcile(deps))
