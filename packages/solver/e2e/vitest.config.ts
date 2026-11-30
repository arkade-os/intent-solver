import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

// Against the local regtest stack of ./stack/up.sh, never with the unit suite: its config collects `test/` only.
export default defineConfig({
  test: {
    dir: fileURLToPath(new URL('.', import.meta.url)),
    include: ['**/*.e2e.test.ts'],
    testTimeout: 15 * 60_000,
    hookTimeout: 120_000,
    // One wallet, one chain, one executor: flows run one at a time.
    fileParallelism: false,
    sequence: { concurrent: false },
    // The SDK's indexer subscriptions use EventSource, behind a flag on Node 24.
    poolOptions: { forks: { execArgv: ['--experimental-eventsource'] } },
  },
})
