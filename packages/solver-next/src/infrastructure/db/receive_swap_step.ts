import type { Looked } from '../../application/look.js'
import { CLAIMED_WITHOUT_PREIMAGE, FILL_NEVER_SEEN, type FillRefusal } from '../../domain/swap/next.js'
import type { LegState } from '../../domain/swap/leg.js'
import type { Swap } from '../../domain/swap/swap.js'

export const RECEIVE_INVOICE_NEVER_ARMED = 'invoice expired before it was ever armed'
export const RECEIVE_CLAIMED_NO_PREIMAGE = 'claimed state with no preimage'
export const RECEIVE_FUNDING_LOST =
  'funding response lost; refund deadline reached with no lockup adopted — review for a stray lockup'

// The words clients and logs already see.
const REFUSED_TO_FUND: Record<FillRefusal, string> = {
  quote_expired: 'invoice_expired',
  deposit_not_locked: 'htlc_not_armed',
  settle_window_too_short: 'settle_window_too_short',
  refund_opens_too_late: 'refund_deadline_too_late',
  refund_alone_opens_too_late: 'unilateral_recourse_after_htlc',
}

const RECORDED_AS: Partial<Record<LegState, string>> = {
  locked: 'adopt',
  claimed: 'record_claim',
  refunded: 'record_refund',
}

export interface ReceiveStep {
  readonly do: string
  readonly reason?: string
}

/** One pass in the words of the `receive_swap` planner: what the pass recorded, or else the step it chose. */
export const receiveStep = (before: Swap, { swap, step }: Looked): ReceiveStep => {
  if (swap.outcome !== before.outcome) return { do: 'fail', reason: swap.outcomeReason ?? undefined }
  if (swap.from.state !== before.from.state) return { do: 'arm' }
  if (swap.to.state !== before.to.state) {
    const recorded = RECORDED_AS[swap.to.state]
    if (recorded === undefined) throw new Error(`no word for a to leg recorded as ${swap.to.state}`)
    return { do: recorded }
  }
  switch (step.do) {
    case 'fill':
      return { do: 'fund' }
    case 'refuse':
      return swap.from.state === 'pending'
        ? { do: 'fail', reason: RECEIVE_INVOICE_NEVER_ARMED }
        : { do: 'fail', reason: `refused to fund: ${REFUSED_TO_FUND[step.reason as FillRefusal]}` }
    case 'stick':
      if (step.reason === CLAIMED_WITHOUT_PREIMAGE) return { do: 'fail', reason: RECEIVE_CLAIMED_NO_PREIMAGE }
      return { do: 'stuck', reason: step.reason === FILL_NEVER_SEEN ? RECEIVE_FUNDING_LOST : step.reason }
    default:
      return { do: step.do }
  }
}

/** The planner names a refund by how it is carried out. To the rule it is one step, and the leg carries it out. */
export const asOneRefund = (old: ReceiveStep): ReceiveStep =>
  old.do === 'start_refund' || old.do === 'refund_unrolled' ? { do: 'refund' } : old
