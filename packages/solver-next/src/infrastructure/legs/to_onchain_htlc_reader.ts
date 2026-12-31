import { hex } from '@scure/base'
import { Reason, ReasonCode } from '../../domain/shared/reason.js'
import type { Timestamp } from '../../domain/shared/time.js'
import { Preimage } from '../../domain/swap/hashlock.js'
import { LegState, Reference, ObservedState, Observation, type Warning } from '../../domain/swap/leg.js'
import type { Swap } from '../../domain/swap/swap.js'
import {
  TxOutcome,
  type HtlcSpend,
  type OperatorTerms,
  type PayoutChain,
  type PayoutHtlc,
  type PayoutHtlcs,
} from '../../ports/onchain.js'
import type { LegReader } from '../../ports/leg.js'
import {
  FUND_LEASE_TIME,
  MAX_UNCONFIRMED_FUNDING_TIME,
  RefundKind,
  DEPOSIT_CLAIM_TIME,
  OnchainHtlc,
  lateFundingDeadlines,
  minClaimTime,
} from '../../domain/contract/onchain_htlc.js'
import { isRefundSettled } from '../../domain/contract/onchain_refund.js'
import { assertUnreachable } from '../../domain/shared/unreachable.js'

export const HtlcWarning = {
  FundingUnconfirmed: 'funding_unconfirmed',
  FundingMustConfirmSoon: 'funding_must_confirm_soon',
  FundingConfirmsTooLate: 'funding_confirms_too_late',
  ClaimRace: 'claim_races_the_deadline',
} as const

const fundingReference = (funding: NonNullable<PayoutHtlc['funding']>): Reference =>
  Reference.of(funding.vout === null ? funding.txid : `${funding.txid}:${funding.vout}`)

const contractOf = (htlc: PayoutHtlc): OnchainHtlc => OnchainHtlc.of(htlc.refundLocktime, htlc.refundCsvDelay)

const revealedPreimage = (swap: Swap, spend: HtlcSpend): Preimage | null => {
  if (spend.preimage?.length !== 32) {
    return null
  }
  const preimage = Preimage.of(hex.encode(spend.preimage))
  return Preimage.opens(preimage, swap.hashlock) ? preimage : null
}

/** The `to` leg of an onchain send: we fund an HTLC on Bitcoin, the client claims it and so shows the preimage. */
// TODO(shadow): fold into `ToOnchainHtlc`. The shadows need the read production makes, and the acting leg reads more.
export class ToOnchainHtlcReader implements LegReader {
  constructor(
    private readonly htlcs: PayoutHtlcs,
    private readonly chain: PayoutChain,
    private readonly operator: OperatorTerms,
  ) {}

  async observe(swap: Swap, now: Timestamp): Promise<Observation> {
    const htlc = await this.htlcs.htlc(swap.id)
    switch (swap.to.state) {
      case LegState.Pending:
        return this.observeUnfunded(htlc, now)
      case LegState.Locking:
        return this.observeFunding(htlc, now)
      case LegState.Locked:
      case LegState.Refunding:
        return this.observeFunded(swap, htlc, now)
      case LegState.Refunded:
        return this.observeRefunded(swap, htlc, now)
      default:
        return Observation.unknown()
    }
  }

  async depositNeededUntil(swap: Swap): Promise<Timestamp> {
    return contractOf(await this.htlcs.htlc(swap.id)).depositNeededUntil()
  }

  private async observeUnfunded(htlc: PayoutHtlc, now: Timestamp): Promise<Observation> {
    const contract = contractOf(htlc)
    const timeNeeded = minClaimTime(htlc.minConfirmations)
    if (contract.terms.refundLocktime.isAtOrBefore(now.plus(timeNeeded))) {
      const { refundLocktime, minConfirmations, depositRefundOpensAt } = htlc
      const reason = Reason.claimWindowTooShort({
        secondsLeft: refundLocktime.toUnixSeconds() - now.toUnixSeconds(),
        secondsNeeded: timeNeeded.toSeconds(),
        refundNotBefore: refundLocktime.toUnixSeconds(),
        confirmationsToClaim: minConfirmations,
        depositRefundOpensAt: depositRefundOpensAt.toUnixSeconds(),
      })
      return Observation.unusable(reason)
    }
    // Asked only where it counts: no other HTLC needs the operator.
    const isHeldToOperator = contract.terms.kind === RefundKind.Delayed
    if (isHeldToOperator && !contract.meetsBoardingExitDelay(await this.operator.boardingExitDelay())) {
      return Observation.unusable(Reason.of(ReasonCode.BoardingExitDelayNotMet))
    }
    return Observation.pending({ refundOpensAt: contract.quotedRefundOpensAt(), unilateralRefundAfter: null })
  }

  private async observeFunding(htlc: PayoutHtlc, now: Timestamp): Promise<Observation> {
    if (htlc.funding !== null) {
      return Observation.locked({ reference: fundingReference(htlc.funding) })
    }
    if (!htlc.isFundingSigned) {
      // The address is public, so anyone can pay to it.
      const isPayout = (output: { valueSats: number }): boolean => output.valueSats === htlc.payoutSats
      const ours = (await this.chain.outputsAt(htlc)).find(isPayout)
      if (ours) {
        return Observation.locked({ reference: fundingReference(ours) })
      }
    }
    // Another pass may be signing right now: nothing is weighed or sent until it saved a funding or its lease ran out.
    const leasedAt = htlc.isFundingSigned ? null : htlc.fundingStartedAt
    if (leasedAt !== null && now.isBefore(leasedAt.plus(FUND_LEASE_TIME))) {
      return Observation.pending()
    }
    const again = await this.observeUnfunded(htlc, now)
    return again.state === ObservedState.Pending ? Observation.pendingResendable(again) : again
  }

  private async observeFunded(swap: Swap, htlc: PayoutHtlc, now: Timestamp): Promise<Observation> {
    if (htlc.funding === null || htlc.funding.vout === null) {
      return Observation.unusable(Reason.of(ReasonCode.NoFundingOutpoint))
    }
    const ourRefund = await this.observeOurRefund(swap, htlc)
    if (ourRefund !== null) {
      return ourRefund
    }
    const spend = await this.chain.spendOf(htlc)
    return spend === null ? this.observeUnclaimed(swap, htlc, now) : this.observeSpent(swap, htlc, spend, now)
  }

  private async observeOurRefund(swap: Swap, htlc: PayoutHtlc): Promise<Observation | null> {
    if (swap.to.state !== LegState.Refunding || !htlc.isRefundSent) {
      return null
    }
    const { outcome, txid } = await this.chain.refundOutcome(htlc)
    if (outcome === TxOutcome.Confirmed) {
      return Observation.refunded(txid === null ? undefined : Reference.of(txid))
    }
    // Until the refund confirms the client can still claim, so it is not refunded yet. In the mempool it counts as refundable.
    return outcome === TxOutcome.Mempool ? Observation.refundable() : null
  }

  // Read again before the deposit is let go: what spends the HTLC by then says whether our refund stood.
  private async observeRefunded(swap: Swap, htlc: PayoutHtlc, now: Timestamp): Promise<Observation> {
    const hasOutpoint = htlc.funding !== null && htlc.funding.vout !== null
    if (!hasOutpoint || !isRefundSettled(swap.to.since, now)) {
      return Observation.unknown()
    }
    const spend = await this.chain.spendOf(htlc)
    if (spend === null) {
      return Observation.locked()
    }
    const preimage = revealedPreimage(swap, spend)
    if (preimage !== null) {
      return Observation.claimed({ preimage })
    }
    // A spend that shows no preimage is a refund, and one still unconfirmed can be outbid by a claim.
    const isOursConfirmed = htlc.isRefundSent && (await this.chain.refundOutcome(htlc)).outcome === TxOutcome.Confirmed
    return isOursConfirmed || spend.refundToUs?.confirmed ? Observation.refunded() : Observation.locked()
  }

  private async observeSpent(swap: Swap, htlc: PayoutHtlc, spend: HtlcSpend, now: Timestamp): Promise<Observation> {
    const preimage = revealedPreimage(swap, spend)
    if (preimage !== null) {
      return Observation.claimed({ preimage, ...warned(claimRaceWarning(htlc, now)) })
    }
    const { refundToUs, refundedOffchain } = spend
    if (refundToUs?.confirmed) {
      return Observation.refunded(Reference.of(refundToUs.txid))
    }
    // Unconfirmed, a refund anyone may send can still be replaced by a claim: nothing is settled by it.
    if (refundToUs) {
      return this.observeUnclaimed(swap, htlc, now)
    }
    const reason = refundedOffchain
      ? Reason.refundedOffchain(refundedOffchain.outputScript)
      : Reason.of(ReasonCode.SpentByAnother)
    return Observation.unusable(reason)
  }

  private async observeUnclaimed(swap: Swap, htlc: PayoutHtlc, now: Timestamp): Promise<Observation> {
    const contract = contractOf(htlc)
    const knownOpensAt = contract.refundOpensAt(htlc.fundingConfirmedAt)
    if (knownOpensAt !== null && now.isAtOrAfter(knownOpensAt)) {
      return Observation.refundable({ refundOpensAt: knownOpensAt })
    }
    const stuckWarning = stuckFundingWarning(htlc, contract, now)
    if (knownOpensAt !== null && (contract.terms.kind === RefundKind.Delayed || stuckWarning === null)) {
      return Observation.locked({ refundOpensAt: knownOpensAt })
    }

    const isConfirmed = (await this.chain.fundingOutcome(htlc)) === TxOutcome.Confirmed
    const opensAt = knownOpensAt ?? (isConfirmed ? contract.refundOpensAt(now) : null)
    const opens = opensAt === null ? {} : { refundOpensAt: opensAt }
    return Observation.locked({ ...opens, ...warned(isConfirmed ? null : stuckWarning) })
  }
}

const warned = (warning: Warning | null): { warning?: Warning } => (warning === null ? {} : { warning })

// An unconfirmed funding tx blocks every later spend, and only an admin can bump its fee.
const stuckFundingWarning = (htlc: PayoutHtlc, contract: OnchainHtlc, now: Timestamp): Warning | null => {
  const { funding, fundingStartedAt, depositRefundOpensAt, depositBatchExpiresAt } = htlc
  const { terms } = contract
  if (funding === null || fundingStartedAt === null) {
    return null
  }
  if (now.isBefore(fundingStartedAt.plus(MAX_UNCONFIRMED_FUNDING_TIME))) {
    return null
  }
  const unconfirmedFor = now.since(fundingStartedAt)
  const common = {
    txid: funding.txid,
    unconfirmedFor: unconfirmedFor.toSeconds(),
    depositRefundOpensAt: depositRefundOpensAt.toUnixSeconds(),
  }
  switch (terms.kind) {
    case RefundKind.Fixed: {
      const refundNotBefore = terms.refundLocktime.toUnixSeconds()
      return { code: HtlcWarning.FundingUnconfirmed, figures: { ...common, refundNotBefore } }
    }
    case RefundKind.Delayed: {
      const deadlines = lateFundingDeadlines(terms.refundCsvDelay, depositRefundOpensAt, depositBatchExpiresAt)
      const confirmBy = deadlines.confirmBy.toUnixSeconds()
      const noReturn = deadlines.noReturn.toUnixSeconds()
      return now.isAtOrAfter(deadlines.noReturn)
        ? { code: HtlcWarning.FundingConfirmsTooLate, figures: { ...common, noReturn } }
        : { code: HtlcWarning.FundingMustConfirmSoon, figures: { ...common, confirmBy, noReturn } }
    }
    default:
      return assertUnreachable(terms)
  }
}

// The claim may be found with the client's refund nearly open. Claiming anyway is the only option.
const claimRaceWarning = (htlc: PayoutHtlc, now: Timestamp): Warning | null => {
  const { depositRefundOpensAt, refundLocktime } = htlc
  if (depositRefundOpensAt.isAtOrAfter(now.plus(DEPOSIT_CLAIM_TIME))) {
    return null
  }
  const figures = {
    secondsLeft: depositRefundOpensAt.toUnixSeconds() - now.toUnixSeconds(),
    secondsNeeded: DEPOSIT_CLAIM_TIME.toSeconds(),
    depositRefundOpensAt: depositRefundOpensAt.toUnixSeconds(),
    refundNotBefore: refundLocktime.toUnixSeconds(),
  }
  return { code: HtlcWarning.ClaimRace, figures }
}
