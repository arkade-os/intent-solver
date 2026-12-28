import { compareScenario, type Compared, type DifferenceClass, type Scenarios } from './advanceDifference.support.js'
import { runScenario, type AssetRfqTrace } from './assetRfqAdvance.support.js'

export const Skipped = { NotQuoted: 'not_quoted' } as const
export type Skipped = (typeof Skipped)[keyof typeof Skipped]

export const Broken = { FillsLate: 'a fill left after its quote had run out' } as const

const SCENARIOS: Scenarios<AssetRfqTrace, Skipped> = {
  run: runScenario,
  skipOf: (trace) => (trace.quoted ? null : Skipped.NotQuoted),
  pays: 'ark.settle',
  paysAlone: 'the model sends a fill that production, from the same row, does not',
  counted: ['ark.settle'],
  // A lapsed quote is a price the market has left. Held whatever production does.
  brokenIn: ({ lateFills }) => (lateFills > 0 ? [Broken.FillsLate] : []),
}

export const compareAssetRfq = (seed: number, known: readonly DifferenceClass[]): Promise<Compared | Skipped> =>
  compareScenario(seed, known, SCENARIOS)
