// One command for the bridge-settlement PoC, after the stack, anvil, a
// funded wallet and a minted asset are in place.
//
//   E2E_ENV_FILE=.env.regtest node scripts/bridge-settlement-demo.mjs
import { spawnSync } from 'node:child_process'

const run = spawnSync('pnpm', ['test:e2e', 'bridgeSettlement.e2e.test.ts'], {
  stdio: 'inherit',
  env: process.env,
})
process.exit(run.status ?? 1)
