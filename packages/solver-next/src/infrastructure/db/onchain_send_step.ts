import type { Looked } from '../../application/look.js'
import { LOCKUP_EXPIRES_TOO_SOON, SEND_KEY_ROTATED } from '../../application/legs/from_arkade.js'
import { LOCKUP_ARRIVED_LATE } from '../../application/legs/lightning_send_rules.js'
import { HtlcUnusable, HtlcWarning } from '../../application/legs/to_onchain.js'
import type { UnixSeconds } from '../../domain/shared/time.js'
import { FactKind, LegState, Shown, type Figures, type Observation, type Warning } from '../../domain/swap/leg.js'
import { CLAIMED_WITHOUT_PREIMAGE, Do, FillRefusal, warningOf } from '../../domain/swap/next.js'
import type { Swap } from '../../domain/swap/swap.js'
import { OnchainSendRowState } from './onchain_send_row.js'

/** The steps of the `send_onchain_swap` planner, as it names them. A fill and a refund go by one word each. */
export const OnchainSendDo = {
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
  readonly do: string
  readonly reason?: string | null
  readonly alert?: string
  /** With `fail`: what the client has at the lockup to take back. */
  readonly lockupValue?: number
  readonly txid?: string | null
  readonly vout?: number
  readonly preimage?: string
  readonly at?: number
}

export const ONCHAIN_KEY_ROTATED = 'provider key rotated since quote; refusing to fund an unclaimable lockup'
export const ONCHAIN_REFUND_WINDOW_CLOSING = 'refused to fund: refund window closing'
export const ONCHAIN_LOCKUP_ENDS_TOO_SOON = 'refused to fund: the lockup ends too soon after the HTLC refund opens'
export const ONCHAIN_LOCKUP_TAKEN = 'lockup already assigned to another swap'
export const ONCHAIN_CLAIMING_NO_PREIMAGE = 'claiming state with no preimage'
export const ONCHAIN_FOREIGN_SPEND = 'onchain HTLC spent by something other than a matching claim'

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
    case HtlcWarning.ClaimRacesTheDeadline:
      return (
        `claim race: ${f.secondsLeft}s left to claim the arkade lockup, under the ${f.secondsNeeded}s budget ` +
        `(refund_locktime ${f.depositRefundOpensAt}, htlc_locktime ${f.refundNotBefore}) — claiming anyway`
      )
    default:
      return code
  }
}

const figuresOf = (seen: Observation): Figures => (seen.state === Shown.Unusable ? (seen.figures ?? {}) : {})

// What a leg said in a code, or in the words another route uses, put in the words this table's rows carry.
const whyUnusable = (before: Swap, reason: string | null, seen: Looked['seen']): string | null => {
  const from = figuresOf(seen.from)
  const to = figuresOf(seen.to)
  switch (reason) {
    case SEND_KEY_ROTATED:
      return ONCHAIN_KEY_ROTATED
    case LOCKUP_ARRIVED_LATE:
      return `lockup timeout with partial ${before.from.amount.units} sats`
    case LOCKUP_EXPIRES_TOO_SOON:
      return (
        `lockup expires at ${from.expiresAt}, before ${from.neededUntil} — the last moment ` +
        'a claim answering this swap could still need it'
      )
    case HtlcUnusable.ClaimWindowTooShort:
      return (
        `refused to fund: ${to.secondsLeft}s to htlc_locktime ${to.refundNotBefore} is inside ` +
        `the ${to.secondsNeeded}s a ${to.confirmationsToClaim}-confirmation claim needs — the client's arkade ` +
        `lockup is untouched and refunds at ${to.depositRefundOpensAt}`
      )
    case HtlcUnusable.NoFundingOutpoint: {
      const refunding = before.to.state === LegState.Refunding
      const state = refunding ? OnchainSendRowState.RefundingOnchain : OnchainSendRowState.AwaitingClaim
      return `${state} state with no funding txid/vout`
    }
    case HtlcUnusable.SpentByAnother:
      return ONCHAIN_FOREIGN_SPEND
    case HtlcUnusable.RefundedOffchain:
      return (
        `onchain HTLC refunded through a batch registration: the refund is an offchain VTXO at ${to.pkScript}, ` +
        'which a human must recover before its batch expires'
      )
    default:
      return reason
  }
}

const whyNotFilled = (before: Swap, reason: string, seen: Looked['seen']): string => {
  switch (reason) {
    case FillRefusal.TooLittleTimeToSettle:
      return ONCHAIN_REFUND_WINDOW_CLOSING
    case FillRefusal.RefundOpensTooLate:
      return ONCHAIN_LOCKUP_ENDS_TOO_SOON
    case FillRefusal.DepositTakenElsewhere:
      return ONCHAIN_LOCKUP_TAKEN
    case FillRefusal.DepositNotLocked: {
      const held = 'units' in seen.from ? (seen.from.units ?? 0n) : 0n
      return `lockup holds ${held} of ${before.from.amount.units} sats at funding: unrolled, swept or spent`
    }
    case CLAIMED_WITHOUT_PREIMAGE:
      return ONCHAIN_CLAIMING_NO_PREIMAGE
    default:
      return reason
  }
}

const recorded = (before: Swap, { swap, seen }: Looked, now: UnixSeconds): OnchainSendStep | null => {
  if (swap.outcome !== before.outcome) {
    const held = seen.from.state === Shown.Unusable ? seen.from.units : undefined
    const fail = { do: OnchainSendDo.Fail, reason: whyUnusable(before, swap.outcomeReason, seen) }
    return held === undefined ? fail : { ...fail, lockupValue: Number(held) }
  }
  if (swap.from.state !== before.from.state) return { do: OnchainSendDo.AdoptLockup }
  const { to } = swap
  if (to.state === before.to.state) {
    const fundedAndOurs = to.state === LegState.Locked || to.state === LegState.Refunding
    const firstSeenConfirmed = fundedAndOurs && before.to.expiresAt === null && to.expiresAt !== null
    return firstSeenConfirmed ? { do: OnchainSendDo.RecordFillConfirmed, at: now } : null
  }
  switch (to.state) {
    case LegState.Locked: {
      const funding = to.fact(FactKind.Funding)
      if (funding === null || funding === before.to.fact(FactKind.Funding)) return { do: OnchainSendDo.RecordFunded }
      const [txid, vout] = funding.split(':')
      return { do: OnchainSendDo.AdoptFunding, txid, vout: Number(vout) }
    }
    case LegState.Claimed: {
      const warning = warningOf(seen.to)
      const claim = { do: OnchainSendDo.RecordClaim, preimage: swap.preimage ?? undefined }
      return warning === undefined ? claim : { ...claim, alert: alertOf(warning) }
    }
    case LegState.Refunded:
      return { do: OnchainSendDo.RecordRefund, txid: (seen.to.state === Shown.Refunded && seen.to.reference) || null }
    default:
      throw new Error(`no word for a to leg recorded as ${to.state}`)
  }
}

/** One pass in the words of the `send_onchain_swap` planner: what the pass recorded, or else the step it chose. */
export const onchainSendStep = (before: Swap, looked: Looked, now: UnixSeconds): OnchainSendStep => {
  const { step, seen } = looked
  const noted = recorded(before, looked, now)
  if (noted !== null) return noted
  switch (step.do) {
    case Do.Wait:
      return step.warning === undefined
        ? { do: OnchainSendDo.Wait }
        : { do: OnchainSendDo.Wait, alert: alertOf(step.warning) }
    case Do.Fill:
      return { do: OnchainSendDo.Fill }
    case Do.Settle:
      return { do: OnchainSendDo.ClaimLockup }
    case Do.Refund:
      return { do: OnchainSendDo.Refund }
    case Do.Refuse:
    case Do.Stick:
      return { do: OnchainSendDo.Fail, reason: whyNotFilled(before, step.reason, seen) }
  }
}

/** The planner names a fill and a refund by how each is carried out. To the rule each is one step. */
export const asOneFillAndRefund = (old: { readonly do: string }): { readonly do: string } => {
  if (FILLS.includes(old.do)) return { do: OnchainSendDo.Fill }
  return REFUNDS.includes(old.do) ? { do: OnchainSendDo.Refund } : old
}
