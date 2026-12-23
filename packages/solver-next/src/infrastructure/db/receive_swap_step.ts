import type { Looked } from '../../application/look.js'
import { CLAIMED_WITHOUT_PREIMAGE, Do, FILL_NEVER_SEEN, FillRefusal } from '../../domain/swap/next.js'
import { LegState } from '../../domain/swap/leg.js'
import type { Swap } from '../../domain/swap/swap.js'

export const RECEIVE_INVOICE_NEVER_ARMED = 'invoice expired before it was ever armed'
export const RECEIVE_CLAIMED_NO_PREIMAGE = 'claimed state with no preimage'
export const RECEIVE_FUNDING_LOST =
  'funding response lost; refund deadline reached with no lockup adopted — review for a stray lockup'

// The words clients and logs already see.
// A hold invoice is nobody else's deposit, so no word is needed for one taken elsewhere.
const REFUSED_TO_FUND: Partial<Record<FillRefusal, string>> = {
  [FillRefusal.QuoteExpired]: 'invoice_expired',
  [FillRefusal.DepositNotLocked]: 'htlc_not_armed',
  [FillRefusal.TooLittleTimeToSettle]: 'settle_window_too_short',
  [FillRefusal.RefundOpensTooLate]: 'refund_deadline_too_late',
  [FillRefusal.RefundAloneOpensTooLate]: 'unilateral_recourse_after_htlc',
}

/** The steps of the `receive_swap` planner, as it names them. */
export const ReceiveDo = {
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
  [LegState.Locked]: ReceiveDo.Adopt,
  [LegState.Claimed]: ReceiveDo.RecordClaim,
  [LegState.Refunded]: ReceiveDo.RecordRefund,
}

export interface ReceiveStep {
  readonly do: string
  readonly reason?: string
}

/** One pass in the words of the `receive_swap` planner: what the pass recorded, or else the step it chose. */
export const receiveStep = (before: Swap, { swap, step }: Looked): ReceiveStep => {
  if (swap.outcome !== before.outcome) return { do: ReceiveDo.Fail, reason: swap.outcomeReason ?? undefined }
  if (swap.from.state !== before.from.state) return { do: ReceiveDo.Arm }
  if (swap.to.state !== before.to.state) {
    const recorded = RECORDED_AS[swap.to.state]
    if (recorded === undefined) throw new Error(`no word for a to leg recorded as ${swap.to.state}`)
    return { do: recorded }
  }
  switch (step.do) {
    case Do.Fill:
      return { do: ReceiveDo.Fund }
    case Do.Refuse:
      return swap.from.state === LegState.Pending
        ? { do: ReceiveDo.Fail, reason: RECEIVE_INVOICE_NEVER_ARMED }
        : { do: ReceiveDo.Fail, reason: `refused to fund: ${REFUSED_TO_FUND[step.reason as FillRefusal]}` }
    case Do.Stick:
      if (step.reason === CLAIMED_WITHOUT_PREIMAGE) return { do: ReceiveDo.Fail, reason: RECEIVE_CLAIMED_NO_PREIMAGE }
      return { do: ReceiveDo.Stuck, reason: step.reason === FILL_NEVER_SEEN ? RECEIVE_FUNDING_LOST : step.reason }
    default:
      return { do: step.do }
  }
}

/** The planner names a refund by how it is carried out. To the rule it is one step, and the leg carries it out. */
export const asOneRefund = (old: ReceiveStep): ReceiveStep =>
  old.do === ReceiveDo.StartRefund || old.do === ReceiveDo.RefundUnrolled ? { do: ReceiveDo.Refund } : old
