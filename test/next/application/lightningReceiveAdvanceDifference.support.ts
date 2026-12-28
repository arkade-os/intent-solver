import { compareScenario, type Compared, type DifferenceClass, type Scenarios } from './advanceDifference.support.js'
import { runScenario, type ReceiveTrace } from './lightningReceiveAdvance.support.js'

export const Skipped = { NotQuoted: 'not_quoted', Coupled: 'coupled' } as const
export type Skipped = (typeof Skipped)[keyof typeof Skipped]

const skipOf = (trace: ReceiveTrace): Skipped | null => {
  if (!trace.quoted) {
    return Skipped.NotQuoted
  }
  return trace.coupled ? Skipped.Coupled : null
}

const SCENARIOS: Scenarios<ReceiveTrace, Skipped> = {
  run: runScenario,
  skipOf,
  pays: 'ark.fund',
  paysAlone: 'the model funds a lockup that production, from the same row, does not',
  counted: ['ark.fund', 'ark.refund', 'ln.settleHold', 'ln.cancelHold'],
  brokenIn: () => [],
}

export const compareLightningReceive = (seed: number, known: readonly DifferenceClass[]): Promise<Compared | Skipped> =>
  compareScenario(seed, known, SCENARIOS)
