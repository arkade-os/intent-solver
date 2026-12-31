import type { Decision } from '../../domain/swap/route.js'
import { HtlcWarning } from '../legs/to_onchain_htlc_reader.js'
import type { Reason } from '../../domain/shared/reason.js'
import type { Timestamp } from '../../domain/shared/time.js'
import { FactKind, LegState, ObservedState, type Warning } from '../../domain/swap/leg.js'
import { StepKind, warningOf } from '../../domain/swap/next_step.js'
import { NoWordForLegState } from '../../domain/swap/error.js'
import type { Swap } from '../../domain/swap/swap.js'
import { ONCHAIN_SEND_STEP_WORDS } from './onchain_send_reasons.js'
import { OnchainSendRowState } from './onchain_send_row.js'
import { wordsOf } from './reason_words.js'
import { assertUnreachable } from '../../domain/shared/unreachable.js'

export { OnchainSendFailure } from './onchain_send_reasons.js'

/** The steps of the `send_onchain_swap` planner, as it names them. A fill and a refund each have one step name here. */
export const OnchainSendStepKind = {
  Wait: 'wait',
  AdoptLockup: 'adopt_lockup',
  Fill: 'fill',
  RecordFunded: 'record_funded',
  AdoptFunding: 'adopt_funding',
  RecordFillConfirmed: 'record_fill_confirmed',
  RecordClaim: 'record_claim',
  ClaimLockup: 'claim_lockup',
  Refund: 'refund',
  RecordRefund: 'record_refund',
  Fail: 'fail',
} as const

/** How the planner names the ways of carrying out a fill and a refund. */
export const OnchainSendWay = {
  EnterFunding: 'enter_funding',
  SubmitFunding: 'submit_funding',
  PublishRecorded: 'publish_recorded',
  StartRefund: 'start_refund',
  BumpRefund: 'bump_refund',
  PushRefund: 'push_refund',
  ReplaceCovenantRefund: 'replace_covenant_refund',
} as const

const FILLS: readonly string[] = [
  OnchainSendWay.EnterFunding,
  OnchainSendWay.SubmitFunding,
  OnchainSendWay.PublishRecorded,
]
const REFUNDS: readonly string[] = [
  OnchainSendWay.StartRefund,
  OnchainSendWay.BumpRefund,
  OnchainSendWay.PushRefund,
  OnchainSendWay.ReplaceCovenantRefund,
]

export interface OnchainSendStep {
  readonly kind: string
  readonly reason?: string | null
  readonly alert?: string
  /** With `fail`: what the client has at the lockup to take back. */
  readonly lockupValue?: number
  readonly txid?: string | null
  readonly vout?: number
  readonly preimage?: string
  readonly at?: number
}

const alertOf = ({ code, figures: f = {} }: Warning): string => {
  const unconfirmed = `funding ${f.txid} unconfirmed ${f.unconfirmedFor}s after broadcast`
  switch (code) {
    case HtlcWarning.FundingUnconfirmed:
      return (
        `${unconfirmed} — bump or CPFP before ${f.depositRefundOpensAt} (the client reclaims the Arkade lockup ` +
        `at refund_locktime ${f.depositRefundOpensAt}, so a confirm our refund cannot follow in time pays both ` +
        `sides); htlc_locktime ${f.refundNotBefore}`
      )
    case HtlcWarning.FundingConfirmsTooLate:
      return (
        `${unconfirmed}, past ${f.noReturn}: once it confirms, our refund opens only after the client can reclaim ` +
        `the Arkade lockup at refund_locktime ${f.depositRefundOpensAt}, so a client claim after that is paid twice`
      )
    case HtlcWarning.FundingMustConfirmSoon:
      return (
        `${unconfirmed} — bump or CPFP before ${f.confirmBy}, so our refund can confirm ahead of the client ` +
        `reclaiming the Arkade lockup at refund_locktime ${f.depositRefundOpensAt}; after ${f.noReturn} it cannot ` +
        'even open in time'
      )
    case HtlcWarning.ClaimRace:
      return (
        `claim race: ${f.secondsLeft}s left to claim the arkade lockup, under the ${f.secondsNeeded}s budget ` +
        `(refund_locktime ${f.depositRefundOpensAt}, htlc_locktime ${f.refundNotBefore}) — claiming anyway`
      )
    default:
      return code
  }
}

const wordsFor = (before: Swap, reason: Reason): string => {
  const isRefunding = before.to.state === LegState.Refunding
  const rowState = isRefunding ? OnchainSendRowState.RefundingOnchain : OnchainSendRowState.AwaitingClaim
  return wordsOf(ONCHAIN_SEND_STEP_WORDS, reason, { amountUnits: before.from.amount.units, rowState })
}

const recordedStep = (before: Swap, { swap, observed }: Decision, now: Timestamp): OnchainSendStep | null => {
  if (swap.outcome !== before.outcome) {
    const held = observed.from.state === ObservedState.Unusable ? observed.from.units : undefined
    const { outcomeReason } = swap
    const reason = outcomeReason === null ? null : wordsFor(before, outcomeReason)
    const fail = { kind: OnchainSendStepKind.Fail, reason }
    return held === undefined ? fail : { ...fail, lockupValue: Number(held) }
  }
  if (swap.from.state !== before.from.state) {
    return { kind: OnchainSendStepKind.AdoptLockup }
  }
  const { to } = swap
  if (to.state === before.to.state) {
    const isFunded = to.state === LegState.Locked || to.state === LegState.Refunding
    const isNewlyConfirmed = isFunded && before.to.refundOpensAt === null && to.refundOpensAt !== null
    return isNewlyConfirmed ? { kind: OnchainSendStepKind.RecordFillConfirmed, at: now.toUnixSeconds() } : null
  }
  switch (to.state) {
    case LegState.Locked: {
      const funding = to.fact(FactKind.Funding)
      if (funding === null || funding === before.to.fact(FactKind.Funding)) {
        return { kind: OnchainSendStepKind.RecordFunded }
      }
      const [txid, vout] = funding.split(':')
      return { kind: OnchainSendStepKind.AdoptFunding, txid, vout: Number(vout) }
    }
    case LegState.Claimed: {
      const warning = warningOf(observed.to)
      const claim = { kind: OnchainSendStepKind.RecordClaim, preimage: swap.preimage ?? undefined }
      return warning === undefined ? claim : { ...claim, alert: alertOf(warning) }
    }
    case LegState.Refunded:
      return {
        kind: OnchainSendStepKind.RecordRefund,
        txid: (observed.to.state === ObservedState.Refunded && observed.to.reference) || null,
      }
    default:
      throw new NoWordForLegState(to.state)
  }
}

/** One pass in the words of the `send_onchain_swap` planner: what the pass recorded, or else the step it chose. */
export const onchainSendStep = (before: Swap, decision: Decision, now: Timestamp): OnchainSendStep => {
  const { step } = decision
  const fromRecord = recordedStep(before, decision, now)
  if (fromRecord !== null) {
    return fromRecord
  }
  switch (step.kind) {
    case StepKind.Wait:
      return step.warning === undefined
        ? { kind: OnchainSendStepKind.Wait }
        : { kind: OnchainSendStepKind.Wait, alert: alertOf(step.warning) }
    case StepKind.Fill:
      return { kind: OnchainSendStepKind.Fill }
    case StepKind.Settle:
      return { kind: OnchainSendStepKind.ClaimLockup }
    case StepKind.Refund:
      return { kind: OnchainSendStepKind.Refund }
    case StepKind.Refuse:
    case StepKind.Halt:
      return { kind: OnchainSendStepKind.Fail, reason: wordsFor(before, step.reason) }
    default:
      return assertUnreachable(step)
  }
}

export const asStep = ({ do: kind, ...details }: { readonly do: string }): OnchainSendStep => ({ kind, ...details })

/** The planner names a fill and a refund by how each is carried out. To the rule each is one step. */
export const collapseWays = (old: { readonly do: string }): OnchainSendStep => {
  if (FILLS.includes(old.do)) {
    return { kind: OnchainSendStepKind.Fill }
  }
  return REFUNDS.includes(old.do) ? { kind: OnchainSendStepKind.Refund } : asStep(old)
}
