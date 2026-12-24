import type { Decision } from '../../application/swap_service.js'
import { StepKind, FillRefusal } from '../../domain/swap/next_step.js'
import type { Swap } from '../../domain/swap/swap.js'
import { ObservedState } from '../../domain/swap/leg.js'

// These strings are what clients and logs already see. The leg refuses a lockup short of the amount with its own message.
const REFUSED_TO_PAY: Partial<Record<FillRefusal, string>> = {
  [FillRefusal.QuoteExpired]: 'invoice_expired',
  [FillRefusal.SettleWindowTooShort]: 'claim_window_too_short',
  [FillRefusal.RefundOpensTooLate]: 'cltv_budget_too_short',
  [FillRefusal.UnilateralRefundTooLate]: 'uncapped_route_deadline_too_short',
}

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
  if (swap.from.state !== before.from.state) {
    return { kind: SendStepKind.AdoptLockup }
  }
  if (step.kind === StepKind.Fill) {
    return { kind: SendStepKind.StartPaying }
  }
  if (step.kind !== StepKind.Refuse) {
    return { kind: step.kind }
  }
  if (step.reason === FillRefusal.DepositTakenElsewhere) {
    return { kind: SendStepKind.Fail, reason: 'lockup already assigned to another swap' }
  }
  return { kind: SendStepKind.Fail, reason: `refused to pay: ${REFUSED_TO_PAY[step.reason as FillRefusal]}` }
}
