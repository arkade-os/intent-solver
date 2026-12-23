import { hex } from '@scure/base'
import { UnixSeconds } from '../../domain/shared/time.js'
import { Preimage } from '../../domain/swap/hashlock.js'
import {
  LegState,
  Reference,
  ObservedState,
  type Figures,
  type Observation,
  type Warning,
} from '../../domain/swap/leg.js'
import type { Swap } from '../../domain/swap/swap.js'
import { TxOutcome, type HtlcSpend, type PayoutChain, type PayoutHtlc, type PayoutHtlcs } from '../../ports/onchain.js'
import type { LegReader } from '../../ports/leg.js'
import {
  FUNDING_UNCONFIRMED_TOO_LONG,
  RefundKind,
  TIME_TO_COLLECT_THE_DEPOSIT,
  depositNeededUntil,
  lateFundingDeadlines,
  refundOpensAsQuoted,
  refundOpensAt,
  refundTerms,
  timeTheClaimNeeds,
} from '../../domain/contract/onchain_htlc.js'

export const HtlcUnusable = {
  ClaimWindowTooShort: 'claim_window_too_short',
  NoFundingOutpoint: 'no_funding_outpoint',
  SpentByAnother: 'spent_by_another',
  RefundedOffchain: 'refunded_offchain',
} as const

export const HtlcWarning = {
  FundingUnconfirmed: 'funding_unconfirmed',
  FundingMustConfirmSoon: 'funding_must_confirm_soon',
  FundingConfirmsTooLate: 'funding_confirms_too_late',
  ClaimRacesTheDeadline: 'claim_races_the_deadline',
} as const

const unusable = (reason: string, figures: Figures = {}): Observation => ({
  state: ObservedState.Unusable,
  reason,
  figures,
})

const fundingReference = (funding: NonNullable<PayoutHtlc['funding']>): Reference =>
  Reference.of(funding.vout === null ? funding.txid : `${funding.txid}:${funding.vout}`)

// The port's numbers become times as they are. What the leg hands on is checked where it leaves.
const timesOf = (htlc: PayoutHtlc) => ({
  terms: refundTerms(htlc.refundNotBefore, htlc.refundDelay),
  fundingConfirmedAt: htlc.fundingConfirmedAt as UnixSeconds | null,
  depositRefundOpensAt: htlc.depositRefundOpensAt as UnixSeconds,
  depositBatchExpiresAt: htlc.depositBatchExpiresAt as UnixSeconds | null,
})
type HtlcTimes = ReturnType<typeof timesOf>

const revealed = (swap: Swap, spend: HtlcSpend): Preimage | null => {
  if (spend.preimage?.length !== 32) return null
  const preimage = Preimage.of(hex.encode(spend.preimage))
  return Preimage.opens(preimage, swap.hashlock) ? preimage : null
}

/** The `to` leg of an onchain send: we fund an HTLC on Bitcoin, the client claims it and so shows the preimage. */
export class ToOnchain implements LegReader {
  constructor(
    private readonly htlcs: PayoutHtlcs,
    private readonly chain: PayoutChain,
  ) {}

  async observe(swap: Swap, now: UnixSeconds): Promise<Observation> {
    const htlc = await this.htlcs.htlc(swap.id)
    switch (swap.to.state) {
      case LegState.Pending:
        return this.unfunded(htlc, now)
      case LegState.Locking:
        return this.funding(htlc, now)
      case LegState.Locked:
      case LegState.Refunding:
        return this.funded(swap, htlc, now)
      default:
        return { state: ObservedState.Unknown }
    }
  }

  async depositNeededUntil(swap: Swap): Promise<UnixSeconds> {
    return UnixSeconds.of(depositNeededUntil(timesOf(await this.htlcs.htlc(swap.id)).terms))
  }

  private unfunded(htlc: PayoutHtlc, now: UnixSeconds): Observation {
    const secondsLeft = htlc.refundNotBefore - now
    const secondsNeeded = timeTheClaimNeeds(htlc.confirmationsToClaim)
    if (secondsLeft <= secondsNeeded) {
      const { refundNotBefore, confirmationsToClaim, depositRefundOpensAt } = htlc
      return unusable(HtlcUnusable.ClaimWindowTooShort, {
        secondsLeft,
        secondsNeeded,
        refundNotBefore,
        confirmationsToClaim,
        depositRefundOpensAt,
      })
    }
    return { state: ObservedState.Pending, refundOpensAt: UnixSeconds.of(refundOpensAsQuoted(timesOf(htlc).terms)) }
  }

  private async funding(htlc: PayoutHtlc, now: UnixSeconds): Promise<Observation> {
    if (htlc.funding !== null) return { state: ObservedState.Locked, reference: fundingReference(htlc.funding) }
    if (!htlc.fundingSigned) {
      // The address is public, so anyone can pay to it.
      const ofExactlyThePayout = (output: { valueSats: number }): boolean => output.valueSats === htlc.payoutSats
      const ours = (await this.chain.outputsAt(htlc)).find(ofExactlyThePayout)
      if (ours) return { state: ObservedState.Locked, reference: fundingReference(ours) }
    }
    const again = this.unfunded(htlc, now)
    return again.state === ObservedState.Pending ? { ...again, mayResend: true } : again
  }

  private async funded(swap: Swap, htlc: PayoutHtlc, now: UnixSeconds): Promise<Observation> {
    if (htlc.funding === null || htlc.funding.vout === null) return unusable(HtlcUnusable.NoFundingOutpoint)
    if (swap.to.state === LegState.Refunding && htlc.refundSent) {
      const { outcome, txid } = await this.chain.refundOutcome(htlc)
      if (outcome === TxOutcome.Confirmed) return { state: ObservedState.Refunded, ...referenceTo(txid) }
      // Until it confirms the client can still claim, so it is not back yet. The mempool took it: it is open.
      if (outcome === TxOutcome.Mempool) return { state: ObservedState.Refundable }
    }
    const spend = await this.chain.spendOf(htlc)
    if (spend === null) return this.unclaimed(swap, htlc, now)
    const preimage = revealed(swap, spend)
    if (preimage !== null) return { state: ObservedState.Claimed, preimage, ...warned(claimRace(htlc, now)) }
    const { refundToUs, refundedOffchain } = spend
    if (refundToUs?.confirmed) return { state: ObservedState.Refunded, reference: Reference.of(refundToUs.txid) }
    // Unconfirmed, a refund anyone may send can still be replaced by a claim: nothing is settled by it.
    if (refundToUs) return this.unclaimed(swap, htlc, now)
    return refundedOffchain
      ? unusable(HtlcUnusable.RefundedOffchain, { pkScript: refundedOffchain.pkScript })
      : unusable(HtlcUnusable.SpentByAnother)
  }

  private async unclaimed(swap: Swap, htlc: PayoutHtlc, now: UnixSeconds): Promise<Observation> {
    const times = timesOf(htlc)
    const { terms } = times
    const known = refundOpensAt(terms, times.fundingConfirmedAt)
    if (known !== null && now >= known) return { state: ObservedState.Refundable, refundOpensAt: UnixSeconds.of(known) }
    const state = ObservedState.Locked
    const stuck = fundingStuck(htlc, times, now)
    if (known !== null && (terms.kind === RefundKind.Delayed || stuck === null))
      return { state, refundOpensAt: UnixSeconds.of(known) }

    const confirmed = (await this.chain.fundingOutcome(htlc)) === TxOutcome.Confirmed
    const opensAt = known ?? (confirmed ? refundOpensAt(terms, now) : null)
    const opens = opensAt === null ? {} : { refundOpensAt: UnixSeconds.of(opensAt) }
    return { state, ...opens, ...warned(confirmed ? null : stuck) }
  }
}

const referenceTo = (txid: string | null): { reference?: Reference } =>
  txid === null ? {} : { reference: Reference.of(txid) }

const warned = (warning: Warning | null): { warning?: Warning } => (warning === null ? {} : { warning })

// A funding nothing confirmed blocks every later spend, and only a person can raise its fee.
const fundingStuck = (htlc: PayoutHtlc, times: HtlcTimes, now: UnixSeconds): Warning | null => {
  const { funding, fundingStartedAt } = htlc
  const { terms, depositRefundOpensAt, depositBatchExpiresAt } = times
  if (funding === null || fundingStartedAt === null) return null
  const unconfirmedFor = now - fundingStartedAt
  if (unconfirmedFor < FUNDING_UNCONFIRMED_TOO_LONG) return null
  const common = { txid: funding.txid, unconfirmedFor, depositRefundOpensAt }
  switch (terms.kind) {
    case RefundKind.Fixed: {
      const { refundNotBefore } = terms
      return { code: HtlcWarning.FundingUnconfirmed, figures: { ...common, refundNotBefore } }
    }
    case RefundKind.Delayed: {
      const { confirmBy, noReturn } = lateFundingDeadlines(
        terms.refundDelay,
        depositRefundOpensAt,
        depositBatchExpiresAt,
      )
      return now >= noReturn
        ? { code: HtlcWarning.FundingConfirmsTooLate, figures: { ...common, noReturn } }
        : { code: HtlcWarning.FundingMustConfirmSoon, figures: { ...common, confirmBy, noReturn } }
    }
  }
}

// The claim may be found with the client's refund nearly open. Collecting anyway is the only recourse.
const claimRace = (htlc: PayoutHtlc, now: UnixSeconds): Warning | null => {
  const { depositRefundOpensAt, refundNotBefore } = htlc
  const secondsLeft = depositRefundOpensAt - now
  if (secondsLeft >= TIME_TO_COLLECT_THE_DEPOSIT) return null
  const figures = { secondsLeft, secondsNeeded: TIME_TO_COLLECT_THE_DEPOSIT, depositRefundOpensAt, refundNotBefore }
  return { code: HtlcWarning.ClaimRacesTheDeadline, figures }
}
