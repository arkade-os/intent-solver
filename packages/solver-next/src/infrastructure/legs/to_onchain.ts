import { hex } from '@scure/base'
import { Duration, Timestamp } from '../../domain/shared/time.js'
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
  MAX_UNCONFIRMED_FUNDING_TIME,
  RefundKind,
  DEPOSIT_CLAIM_TIME,
  OnchainHtlc,
  lateFundingDeadlines,
  minClaimTime,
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
  ClaimRace: 'claim_races_the_deadline',
} as const

const unusable = (reason: string, figures: Figures = {}): Observation => ({
  state: ObservedState.Unusable,
  reason,
  figures,
})

const fundingReference = (funding: NonNullable<PayoutHtlc['funding']>): Reference =>
  Reference.of(funding.vout === null ? funding.txid : `${funding.txid}:${funding.vout}`)

const timeOrNull = (seconds: number | null): Timestamp | null =>
  seconds === null ? null : Timestamp.ofUnixSeconds(seconds)

const timesOf = (htlc: PayoutHtlc) => ({
  contract: OnchainHtlc.of(
    Timestamp.ofUnixSeconds(htlc.refundLocktime),
    htlc.refundCsvDelay ? Duration.seconds(htlc.refundCsvDelay) : null,
  ),
  fundingConfirmedAt: timeOrNull(htlc.fundingConfirmedAt),
  depositRefundOpensAt: Timestamp.ofUnixSeconds(htlc.depositRefundOpensAt),
  depositBatchExpiresAt: timeOrNull(htlc.depositBatchExpiresAt),
})
type HtlcTimes = ReturnType<typeof timesOf>

const revealedPreimage = (swap: Swap, spend: HtlcSpend): Preimage | null => {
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
      default:
        return { state: ObservedState.Unknown }
    }
  }

  async depositNeededUntil(swap: Swap): Promise<Timestamp> {
    return timesOf(await this.htlcs.htlc(swap.id)).contract.depositNeededUntil()
  }

  private observeUnfunded(htlc: PayoutHtlc, now: Timestamp): Observation {
    const { contract } = timesOf(htlc)
    const timeNeeded = minClaimTime(htlc.minConfirmations)
    if (contract.terms.refundLocktime.isAtOrBefore(now.plus(timeNeeded))) {
      const { refundLocktime, minConfirmations, depositRefundOpensAt } = htlc
      return unusable(HtlcUnusable.ClaimWindowTooShort, {
        secondsLeft: refundLocktime - now.toUnixSeconds(),
        secondsNeeded: timeNeeded.toSeconds(),
        refundNotBefore: refundLocktime,
        confirmationsToClaim: minConfirmations,
        depositRefundOpensAt,
      })
    }
    return { state: ObservedState.Pending, refundOpensAt: contract.quotedRefundOpensAt() }
  }

  private async observeFunding(htlc: PayoutHtlc, now: Timestamp): Promise<Observation> {
    if (htlc.funding !== null) return { state: ObservedState.Locked, reference: fundingReference(htlc.funding) }
    if (!htlc.isFundingSigned) {
      // The address is public, so anyone can pay to it.
      const isPayout = (output: { valueSats: number }): boolean => output.valueSats === htlc.payoutSats
      const ours = (await this.chain.outputsAt(htlc)).find(isPayout)
      if (ours) return { state: ObservedState.Locked, reference: fundingReference(ours) }
    }
    const again = this.observeUnfunded(htlc, now)
    return again.state === ObservedState.Pending ? { ...again, canResend: true } : again
  }

  private async observeFunded(swap: Swap, htlc: PayoutHtlc, now: Timestamp): Promise<Observation> {
    if (htlc.funding === null || htlc.funding.vout === null) return unusable(HtlcUnusable.NoFundingOutpoint)
    if (swap.to.state === LegState.Refunding && htlc.isRefundSent) {
      const { outcome, txid } = await this.chain.refundOutcome(htlc)
      if (outcome === TxOutcome.Confirmed) return { state: ObservedState.Refunded, ...referenceTo(txid) }
      // Until the refund confirms the client can still claim, so it is not refunded yet. In the mempool it counts as refundable.
      if (outcome === TxOutcome.Mempool) return { state: ObservedState.Refundable }
    }
    const spend = await this.chain.spendOf(htlc)
    if (spend === null) return this.observeUnclaimed(swap, htlc, now)
    const preimage = revealedPreimage(swap, spend)
    if (preimage !== null) return { state: ObservedState.Claimed, preimage, ...warned(claimRaceWarning(htlc, now)) }
    const { refundToUs, refundedOffchain } = spend
    if (refundToUs?.confirmed) return { state: ObservedState.Refunded, reference: Reference.of(refundToUs.txid) }
    // Unconfirmed, a refund anyone may send can still be replaced by a claim: nothing is settled by it.
    if (refundToUs) return this.observeUnclaimed(swap, htlc, now)
    return refundedOffchain
      ? unusable(HtlcUnusable.RefundedOffchain, { pkScript: refundedOffchain.pkScript })
      : unusable(HtlcUnusable.SpentByAnother)
  }

  private async observeUnclaimed(swap: Swap, htlc: PayoutHtlc, now: Timestamp): Promise<Observation> {
    const times = timesOf(htlc)
    const { contract } = times
    const knownOpensAt = contract.refundOpensAt(times.fundingConfirmedAt)
    if (knownOpensAt !== null && now.isAtOrAfter(knownOpensAt)) {
      return { state: ObservedState.Refundable, refundOpensAt: knownOpensAt }
    }
    const state = ObservedState.Locked
    const stuckWarning = stuckFundingWarning(htlc, times, now)
    if (knownOpensAt !== null && (contract.terms.kind === RefundKind.Delayed || stuckWarning === null))
      return { state, refundOpensAt: knownOpensAt }

    const isConfirmed = (await this.chain.fundingOutcome(htlc)) === TxOutcome.Confirmed
    const opensAt = knownOpensAt ?? (isConfirmed ? contract.refundOpensAt(now) : null)
    const opens = opensAt === null ? {} : { refundOpensAt: opensAt }
    return { state, ...opens, ...warned(isConfirmed ? null : stuckWarning) }
  }
}

const referenceTo = (txid: string | null): { reference?: Reference } =>
  txid === null ? {} : { reference: Reference.of(txid) }

const warned = (warning: Warning | null): { warning?: Warning } => (warning === null ? {} : { warning })

// An unconfirmed funding tx blocks every later spend, and only an operator can bump its fee.
const stuckFundingWarning = (htlc: PayoutHtlc, times: HtlcTimes, now: Timestamp): Warning | null => {
  const { funding, fundingStartedAt } = htlc
  const { depositRefundOpensAt, depositBatchExpiresAt } = times
  const { terms } = times.contract
  if (funding === null || fundingStartedAt === null) return null
  const startedAt = Timestamp.ofUnixSeconds(fundingStartedAt)
  if (now.isBefore(startedAt.plus(MAX_UNCONFIRMED_FUNDING_TIME))) return null
  const unconfirmedFor = now.since(startedAt)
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
  }
}

// The claim may be found with the client's refund nearly open. Claiming anyway is the only option.
const claimRaceWarning = (htlc: PayoutHtlc, now: Timestamp): Warning | null => {
  const { depositRefundOpensAt, refundLocktime } = htlc
  if (Timestamp.ofUnixSeconds(depositRefundOpensAt).isAtOrAfter(now.plus(DEPOSIT_CLAIM_TIME))) return null
  const figures = {
    secondsLeft: depositRefundOpensAt - now.toUnixSeconds(),
    secondsNeeded: DEPOSIT_CLAIM_TIME.toSeconds(),
    depositRefundOpensAt,
    refundNotBefore: refundLocktime,
  }
  return { code: HtlcWarning.ClaimRace, figures }
}
