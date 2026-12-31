import { compareScenario, type Compared, type DifferenceClass, type Scenarios } from './advanceDifference.support.js'
import { runScenario, type OnchainTrace } from './onchainSendAdvance.support.js'

export const Skipped = { NotQuoted: 'not_quoted' } as const
export type Skipped = (typeof Skipped)[keyof typeof Skipped]

export const Broken = {
  FundsTwice: 'two fundings of ours are out at once',
  RefundsWhileFunded: 'the lockup is handed back while a funding of ours is out and not refunded',
} as const

const REFUND = 'ark.refund'

// A lockup handed back while our HTLC can still be claimed pays the client twice. Held whatever production does.
const brokenIn = ({ maxFundingsOut, ticks }: OnchainTrace): string[] => {
  const refundsWhileFunded = ticks.some(
    (tick) => tick.isFundingOut && tick.calls.some((call) => call.startsWith(REFUND)),
  )
  return [
    ...(maxFundingsOut > 1 ? [Broken.FundsTwice] : []),
    ...(refundsWhileFunded ? [Broken.RefundsWhileFunded] : []),
  ]
}

const SCENARIOS: Scenarios<OnchainTrace, Skipped> = {
  run: runScenario,
  skipOf: (trace) => (trace.quoted ? null : Skipped.NotQuoted),
  pays: 'chain.broadcastFunding',
  paysAlone: 'the model sends a funding that production, from the same row, does not',
  counted: ['chain.signFunding', 'chain.broadcastFunding', 'chain.broadcastRefund', 'ark.claim', REFUND],
  brokenIn,
}

export const compareOnchainSend = (seed: number, known: readonly DifferenceClass[]): Promise<Compared | Skipped> =>
  compareScenario(seed, known, SCENARIOS)
