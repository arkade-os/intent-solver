// One command for the bridge-settlement PoC, after the stack, anvil, a
// funded wallet and a minted asset are in place.
//
//   E2E_ENV_FILE=.env.regtest node scripts/bridge-settlement-demo.mjs
import { spawnSync } from 'node:child_process'

const files = ['bridgeSettlement.e2e.test.ts']
if (process.env.LND_SOCKET || process.env.E2E_ENV_FILE?.includes('lnd')) files.push('bridgeLightning.e2e.test.ts')
const run = spawnSync('pnpm', ['test:e2e', ...files], {
  stdio: 'inherit',
  env: process.env,
})
process.exit(run.status ?? 1)
