import type { FillRefusal, FillWindows } from '../domain/swap/next.js'
import type { Swap } from '../domain/swap/swap.js'
import type { Looked } from './look.js'

const MINUTE = 60

/** Lightning send: the client's lockup on Arkade (`FromArkade`) against our payment of their invoice (`ToLightning`). */
export const SEND_WINDOWS: FillWindows = {
  timeToSettle: 90 * MINUTE,
  spareAfterRefundOpens: 120 * MINUTE,
  spareAfterRefundAlone: 120 * MINUTE,
}

// The words clients and logs already see. A lockup short of the amount is refused by its leg, in its own words.
const REFUSED_TO_PAY: Partial<Record<FillRefusal, string>> = {
  quote_expired: 'invoice_expired',
  settle_window_too_short: 'claim_window_too_short',
  refund_opens_too_late: 'cltv_budget_too_short',
  refund_alone_opens_too_late: 'uncapped_route_deadline_too_short',
}

export interface SendStep {
  readonly do: string
  readonly reason?: string | null
  /** With `fail`: what the client has at the lockup to take back. */
  readonly lockupValue?: number
}

/** One pass in the words of the `swap` planner, up to starting the payment. */
export const sendStep = (before: Swap, { swap, step, seen }: Looked): SendStep => {
  if (swap.outcome !== before.outcome) {
    const held = seen.from.state === 'unusable' ? seen.from.units : undefined
    const fail = { do: 'fail', reason: swap.outcomeReason }
    return held === undefined ? fail : { ...fail, lockupValue: Number(held) }
  }
  if (swap.from.state !== before.from.state) return { do: 'adopt_lockup' }
  if (step.do === 'fill') return { do: 'start_paying' }
  if (step.do !== 'refuse') return { do: step.do }
  return { do: 'fail', reason: `refused to pay: ${REFUSED_TO_PAY[step.reason as FillRefusal]}` }
}
