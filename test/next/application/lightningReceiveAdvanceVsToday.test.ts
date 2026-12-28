import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { describeDifferential } from './advanceDifference.support.js'
import { KNOWN } from './lightningReceiveAdvanceClasses.support.js'
import { Skipped, compareLightningReceive } from './lightningReceiveAdvanceDifference.support.js'

// A longer run: RECEIVE_ADVANCE_SEEDS=20000 RECEIVE_ADVANCE_REPORT=/path/report.json pnpm exec vitest run <this file>
describeDifferential({
  title: 'advancing a Lightning receive, against production on the same random scenarios',
  breachTitle: 'never funds alone, and never moves money where production stands halted, outside the register',
  known: KNOWN,
  skips: [Skipped.NotQuoted, Skipped.Coupled],
  compare: (seed) => compareLightningReceive(seed, KNOWN),
  seeds: Number(process.env.RECEIVE_ADVANCE_SEEDS ?? 400),
  from: Number(process.env.RECEIVE_ADVANCE_FROM ?? 0),
  report: process.env.RECEIVE_ADVANCE_REPORT,
  mustSkip: Skipped.Coupled,
})

it('lists every difference it makes on purpose in the register', () => {
  const register = readFileSync(new URL('../../../packages/solver-next/DIFFERENCES.md', import.meta.url), 'utf8')
  const missing = KNOWN.filter(({ isInRegister, name }) => isInRegister && !register.includes(name))
  expect(missing.map(({ name }) => name)).toEqual([])
})
