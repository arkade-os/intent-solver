import type { Decision } from '../../application/route.js'
import { ReasonCode } from '../../domain/shared/reason.js'
import { StepKind } from '../../domain/swap/next_step.js'
import { LegState } from '../../domain/swap/leg.js'
import { NoWordForLegState } from '../../domain/swap/error.js'
import type { Swap } from '../../domain/swap/swap.js'
import { modelWords } from './reason_words.js'

// These strings are what clients and logs already see.
// A hold invoice cannot be another swap's deposit, so there is no message for a deposit taken elsewhere.
const REFUSED_TO_FUND: Partial<Record<ReasonCode, string>> = {
  [ReasonCode.QuoteExpired]: 'invoice_expired',
  [ReasonCode.DepositNotLocked]: 'htlc_not_armed',
  [ReasonCode.SettleWindowTooShort]: 'settle_window_too_short',
  [ReasonCode.RefundOpensTooLate]: 'refund_deadline_too_late',
  [ReasonCode.UnilateralRefundTooLate]: 'unilateral_recourse_after_htlc',
}

/** The steps of the `receive_swap` planner, as it names them. */
export const LightningReceiveStepKind = {
  Wait: 'wait',
  Arm: 'arm',
  Fund: 'fund',
  Adopt: 'adopt',
  RecordClaim: 'record_claim',
  RecordRefund: 'record_refund',
  Settle: 'settle',
  Refund: 'refund',
  StartRefund: 'start_refund',
  RefundUnrolled: 'refund_unrolled',
  Fail: 'fail',
  Stuck: 'stuck',
} as const

const RECORDED_AS: Partial<Record<LegState, string>> = {
  [LegState.Locked]: LightningReceiveStepKind.Adopt,
  [LegState.Claimed]: LightningReceiveStepKind.RecordClaim,
  [LegState.Refunded]: LightningReceiveStepKind.RecordRefund,
}

export interface LightningReceiveStep {
  readonly kind: string
  readonly reason?: string
}

/** One pass in the words of the `receive_swap` planner: what the pass recorded, or else the step it chose. */
export const lightningReceiveStep = (before: Swap, { swap, step }: Decision): LightningReceiveStep => {
  if (swap.outcome !== before.outcome) {
    const { outcomeReason } = swap
    return {
      kind: LightningReceiveStepKind.Fail,
      reason: outcomeReason === null ? undefined : modelWords(outcomeReason),
    }
  }
  if (swap.from.state !== before.from.state) {
    // A hold that already reads settled is not settled again: to the planner that is still its settle.
    return {
      kind: swap.from.state === LegState.Claimed ? LightningReceiveStepKind.Settle : LightningReceiveStepKind.Arm,
    }
  }
  if (swap.to.state !== before.to.state) {
    const recorded = RECORDED_AS[swap.to.state]
    if (recorded === undefined) {
      throw new NoWordForLegState(swap.to.state)
    }
    return { kind: recorded }
  }
  switch (step.kind) {
    case StepKind.Fill:
      return { kind: LightningReceiveStepKind.Fund }
    case StepKind.Refuse:
      return swap.from.state === LegState.Pending
        ? { kind: LightningReceiveStepKind.Fail, reason: 'invoice expired before it was ever armed' }
        : { kind: LightningReceiveStepKind.Fail, reason: `refused to fund: ${REFUSED_TO_FUND[step.reason.code]}` }
    case StepKind.Halt:
      if (step.reason.is(ReasonCode.ClaimedWithoutPreimage)) {
        return { kind: LightningReceiveStepKind.Fail, reason: 'claimed state with no preimage' }
      }
      return {
        kind: LightningReceiveStepKind.Stuck,
        reason: step.reason.is(ReasonCode.FillNeverSeen)
          ? 'funding response lost; refund deadline reached with no lockup adopted — review for a stray lockup'
          : modelWords(step.reason),
      }
    default:
      return { kind: step.kind }
  }
}

/** The planner names a refund by how it is carried out. To the rule it is one step, and the leg carries it out. */
export const collapseRefunds = ({
  do: kind,
  ...rest
}: {
  readonly do: string
  readonly reason?: string
}): LightningReceiveStep =>
  kind === LightningReceiveStepKind.StartRefund || kind === LightningReceiveStepKind.RefundUnrolled
    ? { kind: LightningReceiveStepKind.Refund }
    : { kind, ...rest }
