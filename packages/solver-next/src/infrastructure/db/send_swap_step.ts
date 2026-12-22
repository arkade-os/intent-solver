import type { Looked } from '../../application/look.js'
import { Do, FillRefusal } from '../../domain/swap/next.js'
import type { Swap } from '../../domain/swap/swap.js'
import { Shown } from '../../domain/swap/leg.js'

// The words clients and logs already see. A lockup short of the amount is refused by its leg, in its own words.
const REFUSED_TO_PAY: Partial<Record<FillRefusal, string>> = {
  quote_expired: 'invoice_expired',
  // A lockup with less in it than was adopted is named as today's code names it: by the window it no longer fits.
  deposit_not_locked: 'claim_window_too_short',
  settle_window_too_short: 'claim_window_too_short',
  refund_opens_too_late: 'cltv_budget_too_short',
  refund_alone_opens_too_late: 'uncapped_route_deadline_too_short',
}

export const SEND_LOCKUP_TAKEN = 'lockup already assigned to another swap'

/** The steps of the `swap` planner, as it names them. */
export const SendDo = {
  AdoptLockup: 'adopt_lockup',
  StartPaying: 'start_paying',
  Fail: 'fail',
} as const

export interface SendStep {
  readonly do: string
  readonly reason?: string | null
  /** With `fail`: what the client has at the lockup to take back. */
  readonly lockupValue?: number
}

/** One pass in the words of the `swap` planner, up to starting the payment. */
export const sendStep = (before: Swap, { swap, step, seen }: Looked): SendStep => {
  if (swap.outcome !== before.outcome) {
    const held = seen.from.state === Shown.Unusable ? seen.from.units : undefined
    const fail = { do: SendDo.Fail, reason: swap.outcomeReason }
    return held === undefined ? fail : { ...fail, lockupValue: Number(held) }
  }
  if (swap.from.state !== before.from.state) return { do: SendDo.AdoptLockup }
  if (step.do === Do.Fill) return { do: SendDo.StartPaying }
  if (step.do !== Do.Refuse) return { do: step.do }
  if (step.reason === FillRefusal.DepositTakenElsewhere) return { do: SendDo.Fail, reason: SEND_LOCKUP_TAKEN }
  return { do: SendDo.Fail, reason: `refused to pay: ${REFUSED_TO_PAY[step.reason as FillRefusal]}` }
}
