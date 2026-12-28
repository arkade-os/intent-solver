import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { describeDifferential } from './advanceDifference.support.js'
import { KNOWN } from './assetRfqAdvanceClasses.support.js'
import { Skipped, compareAssetRfq } from './assetRfqAdvanceDifference.support.js'

// A longer run: ASSET_ADVANCE_SEEDS=20000 ASSET_ADVANCE_REPORT=/path/report.json pnpm exec vitest run <this file>
describeDifferential({
  title: 'advancing an asset swap, against production on the same random scenarios',
  breachTitle: 'never fills alone or late, and never moves money where production stands halted, outside the register',
  known: KNOWN,
  skips: [Skipped.NotQuoted],
  compare: (seed) => compareAssetRfq(seed, KNOWN),
  seeds: Number(process.env.ASSET_ADVANCE_SEEDS ?? 400),
  from: Number(process.env.ASSET_ADVANCE_FROM ?? 0),
  report: process.env.ASSET_ADVANCE_REPORT,
  mustSkip: Skipped.NotQuoted,
})

it('lists every difference it makes on purpose in the register', () => {
  const register = readFileSync(new URL('../../../packages/solver-next/DIFFERENCES.md', import.meta.url), 'utf8')
  const missing = KNOWN.filter(({ isInRegister, name }) => isInRegister && !register.includes(name))
  expect(missing.map(({ name }) => name)).toEqual([])
})
