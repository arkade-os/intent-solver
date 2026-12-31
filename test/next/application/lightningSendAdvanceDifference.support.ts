import { compareScenario, type Compared, type DifferenceClass, type Scenarios } from './advanceDifference.support.js'
import { runScenario, type LightningTrace } from './lightningSendAdvance.support.js'

export const Skipped = { NotQuoted: 'not_quoted', Coupled: 'coupled' } as const
export type Skipped = (typeof Skipped)[keyof typeof Skipped]

const skipOf = (trace: LightningTrace): Skipped | null => {
  if (!trace.quoted) {
    return Skipped.NotQuoted
  }
  return trace.coupled ? Skipped.Coupled : null
}

const SCENARIOS: Scenarios<LightningTrace, Skipped> = {
  run: runScenario,
  skipOf,
  pays: 'ln.payInvoice',
  paysAlone: 'the model sends a payment that production, from the same row, does not',
  counted: ['ln.payInvoice', 'ark.claim', 'ark.refund'],
  brokenIn: () => [],
}

export const compareLightningSend = (seed: number, known: readonly DifferenceClass[]): Promise<Compared | Skipped> =>
  compareScenario(seed, known, SCENARIOS)
