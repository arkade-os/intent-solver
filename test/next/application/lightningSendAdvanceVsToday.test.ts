import { describeDifferential } from './advanceDifference.support.js'
import { KNOWN } from './lightningSendAdvanceClasses.support.js'
import { Skipped, compareLightningSend } from './lightningSendAdvanceDifference.support.js'

// A longer run: SEND_ADVANCE_SEEDS=20000 SEND_ADVANCE_REPORT=/path/report.json pnpm exec vitest run <this file>
describeDifferential({
  title: 'advancing a Lightning send, against production on the same random scenarios',
  breachTitle: 'never pays alone, and never moves money where production stands halted, outside the register',
  known: KNOWN,
  skips: [Skipped.NotQuoted, Skipped.Coupled],
  compare: (seed) => compareLightningSend(seed, KNOWN),
  seeds: Number(process.env.SEND_ADVANCE_SEEDS ?? 400),
  from: Number(process.env.SEND_ADVANCE_FROM ?? 0),
  report: process.env.SEND_ADVANCE_REPORT,
  mustSkip: Skipped.Coupled,
})
