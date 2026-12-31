import { describeDifferential } from './advanceDifference.support.js'
import { KNOWN } from './onchainSendAdvanceClasses.support.js'
import { Skipped, compareOnchainSend } from './onchainSendAdvanceDifference.support.js'

// A longer run: ONCHAIN_ADVANCE_SEEDS=20000 ONCHAIN_ADVANCE_REPORT=/path/report.json pnpm exec vitest run <this file>
describeDifferential({
  title: 'advancing an onchain send, against production on the same random scenarios',
  breachTitle:
    'never funds or refunds twice, and never moves money where production stands halted, outside the register',
  known: KNOWN,
  skips: [Skipped.NotQuoted],
  compare: (seed) => compareOnchainSend(seed, KNOWN),
  seeds: Number(process.env.ONCHAIN_ADVANCE_SEEDS ?? 400),
  from: Number(process.env.ONCHAIN_ADVANCE_FROM ?? 0),
  report: process.env.ONCHAIN_ADVANCE_REPORT,
  mustSkip: null,
})
