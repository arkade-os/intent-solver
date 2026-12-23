import type { Decision } from '../../application/decide.js'
import { StepKind, FillRefusal } from '../../domain/swap/next_step.js'
import type { Swap } from '../../domain/swap/swap.js'
import { ObservedState } from '../../domain/swap/leg.js'

// The words clients and logs already see. A lockup short of the amount is refused by its leg, in its own words.
const REFUSED_TO_PAY: Partial<Record<FillRefusal, string>> = {
  [FillRefusal.QuoteExpired]: 'invoice_expired',
  [FillRefusal.TooLittleTimeToSettle]: 'claim_window_too_short',
  [FillRefusal.RefundOpensTooLate]: 'cltv_budget_too_short',
  [FillRefusal.RefundAloneOpensTooLate]: 'uncapped_route_deadline_too_short',
}

export const SEND_LOCKUP_TAKEN = 'lockup already assigned to another swap'

/** The steps of the `swap` planner, as it names them. */
export const SendStepKind = {
  AdoptLockup: 'adopt_lockup',
  StartPaying: 'start_paying',
  Fail: 'fail',
} as const

export interface SendStep {
  readonly kind: string
  readonly reason?: string | null
  /** With `fail`: what the client has at the lockup to take back. */
  readonly lockupValue?: number
}

/** One pass in the words of the `swap` planner, up to starting the payment. */
export const sendStep = (before: Swap, { swap, step, observed }: Decision): SendStep => {
  if (swap.outcome !== before.outcome) {
    const held = observed.from.state === ObservedState.Unusable ? observed.from.units : undefined
    const fail = { kind: SendStepKind.Fail, reason: swap.outcomeReason }
    return held === undefined ? fail : { ...fail, lockupValue: Number(held) }
  }
  if (swap.from.state !== before.from.state) return { kind: SendStepKind.AdoptLockup }
  if (step.kind === StepKind.Fill) return { kind: SendStepKind.StartPaying }
  if (step.kind !== StepKind.Refuse) return { kind: step.kind }
  if (step.reason === FillRefusal.DepositTakenElsewhere) return { kind: SendStepKind.Fail, reason: SEND_LOCKUP_TAKEN }
  return { kind: SendStepKind.Fail, reason: `refused to pay: ${REFUSED_TO_PAY[step.reason as FillRefusal]}` }
}
