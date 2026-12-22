import { hex } from '@scure/base'
import { RuleViolated } from '../../domain/shared/error.js'
import { UnixSeconds } from '../../domain/shared/time.js'
import { Preimage } from '../../domain/swap/hashlock.js'
import { LegState, Reference, Shown, type Figures, type Observation, type Warning } from '../../domain/swap/leg.js'
import type { Swap } from '../../domain/swap/swap.js'
import { TxOutcome, type HtlcSpend, type PayoutChain, type PayoutHtlc, type PayoutHtlcs } from '../../ports/onchain.js'
import type { LegReader } from './leg.js'
import {
  FUNDING_UNCONFIRMED_TOO_LONG,
  TIME_TO_COLLECT_THE_DEPOSIT,
  depositNeededUntil,
  lateFundingDeadlines,
  refundOpensAsQuoted,
  refundOpensAt,
  timeTheClaimNeeds,
} from './onchain_send_rules.js'

/** Why the HTLC cannot be used as agreed. Each comes with figures; the words are chosen where it is shown. */
export const HtlcUnusable = {
  ClaimWindowTooShort: 'claim_window_too_short',
  NoFundingOutpoint: 'no_funding_outpoint',
  SpentByAnother: 'spent_by_another',
  RefundedOffchain: 'refunded_offchain',
} as const

export const HtlcWarning = {
  FundingUnconfirmed: 'funding_unconfirmed',
  /** Its confirmation must come by `confirmBy` for our refund to confirm before the deposit must be collected. */
  FundingMustConfirmSoon: 'funding_must_confirm_soon',
  /** Once it confirms, our refund opens only after the client can take the deposit back. */
  FundingConfirmsTooLate: 'funding_confirms_too_late',
  ClaimRacesTheDeadline: 'claim_races_the_deadline',
} as const

const unusable = (reason: string, figures: Figures = {}): Observation => ({ state: Shown.Unusable, reason, figures })

const fundingReference = (funding: NonNullable<PayoutHtlc['funding']>): Reference =>
  Reference.of(funding.vout === null ? funding.txid : `${funding.txid}:${funding.vout}`)

const revealed = (swap: Swap, spend: HtlcSpend): Preimage | null => {
  if (swap.hashlock === null) throw new RuleViolated(`swap ${swap.id}: an HTLC needs a hashlock`)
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
        return { state: Shown.Unknown }
    }
  }

  /** The last moment a claim answering this swap could still need the client's deposit. */
  async depositNeededUntil(swap: Swap): Promise<UnixSeconds> {
    return UnixSeconds.of(depositNeededUntil(await this.htlcs.htlc(swap.id)))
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
    return { state: Shown.Pending, expiresAt: UnixSeconds.of(refundOpensAsQuoted(htlc)) }
  }

  private async funding(htlc: PayoutHtlc, now: UnixSeconds): Promise<Observation> {
    if (htlc.funding !== null) return { state: Shown.Locked, reference: fundingReference(htlc.funding) }
    if (!htlc.fundingSigned) {
      // The address is this swap's own, and public: only an output of exactly the payout is our funding.
      const ours = (await this.chain.outputsAt(htlc)).find((output) => output.valueSats === htlc.payoutSats)
      if (ours) return { state: Shown.Locked, reference: fundingReference(ours) }
    }
    const again = this.unfunded(htlc, now)
    return again.state === Shown.Pending ? { ...again, mayResend: true } : again
  }

  private async funded(swap: Swap, htlc: PayoutHtlc, now: UnixSeconds): Promise<Observation> {
    if (htlc.funding === null || htlc.funding.vout === null) return unusable(HtlcUnusable.NoFundingOutpoint)
    if (swap.to.state === LegState.Refunding && htlc.refundSent) {
      const { outcome, txid } = await this.chain.refundOutcome(htlc)
      if (outcome === TxOutcome.Confirmed) return { state: Shown.Refunded, ...referenceTo(txid) }
      // Until it confirms the client can still claim, so it is not back yet.
      if (outcome === TxOutcome.Mempool) return { state: Shown.Locked }
    }
    const spend = await this.chain.spendOf(htlc)
    if (spend === null) return this.unclaimed(swap, htlc, now)
    const preimage = revealed(swap, spend)
    if (preimage !== null) return { state: Shown.Claimed, preimage, ...warned(claimRace(htlc, now)) }
    const { refundToUs, refundedOffchain } = spend
    if (refundToUs?.confirmed) return { state: Shown.Refunded, reference: Reference.of(refundToUs.txid) }
    // Unconfirmed, a refund anyone may send can still be replaced by a claim: nothing is settled by it.
    if (refundToUs) return this.unclaimed(swap, htlc, now)
    return refundedOffchain
      ? unusable(HtlcUnusable.RefundedOffchain, { pkScript: refundedOffchain.pkScript })
      : unusable(HtlcUnusable.SpentByAnother)
  }

  private async unclaimed(swap: Swap, htlc: PayoutHtlc, now: UnixSeconds): Promise<Observation> {
    const known = refundOpensAt(htlc, htlc.fundingConfirmedAt)
    if (known !== null && now >= known) return { state: Shown.Locked, expiresAt: UnixSeconds.of(known) }
    // A refund begun earlier is carried on whenever the leg shows locked, so one that cannot be sent yet shows
    // pending. Only a refund that anyone may send, seen and then dropped, leaves a swap refunding this early.
    const state = swap.to.state === LegState.Refunding ? Shown.Pending : Shown.Locked
    const stuck = fundingStuck(htlc, now)
    if (known !== null && (htlc.refundDelay || stuck === null)) return { state, expiresAt: UnixSeconds.of(known) }

    const confirmed = (await this.chain.fundingOutcome(htlc)) === TxOutcome.Confirmed
    const opensAt = known ?? (confirmed ? refundOpensAt(htlc, now) : null)
    const expires = opensAt === null ? {} : { expiresAt: UnixSeconds.of(opensAt) }
    return { state, ...expires, ...warned(confirmed ? null : stuck) }
  }
}

const referenceTo = (txid: string | null): { reference?: Reference } =>
  txid === null ? {} : { reference: Reference.of(txid) }

const warned = (warning: Warning | null): { warning?: Warning } => (warning === null ? {} : { warning })

// A funding nothing confirmed blocks every later spend, and only a person can raise its fee.
const fundingStuck = (htlc: PayoutHtlc, now: UnixSeconds): Warning | null => {
  const { funding, fundingStartedAt, refundDelay, refundNotBefore, depositRefundOpensAt } = htlc
  if (funding === null || fundingStartedAt === null) return null
  const unconfirmedFor = now - fundingStartedAt
  if (unconfirmedFor < FUNDING_UNCONFIRMED_TOO_LONG) return null
  const common = { txid: funding.txid, unconfirmedFor, depositRefundOpensAt }
  if (!refundDelay) return { code: HtlcWarning.FundingUnconfirmed, figures: { ...common, refundNotBefore } }
  const { confirmBy, noReturn } = lateFundingDeadlines(refundDelay, depositRefundOpensAt, htlc.depositBatchExpiresAt)
  return now >= noReturn
    ? { code: HtlcWarning.FundingConfirmsTooLate, figures: { ...common, noReturn } }
    : { code: HtlcWarning.FundingMustConfirmSoon, figures: { ...common, confirmBy, noReturn } }
}

// The claim may be found with the client's refund nearly open. Collecting anyway is the only recourse.
const claimRace = (htlc: PayoutHtlc, now: UnixSeconds): Warning | null => {
  const { depositRefundOpensAt, refundNotBefore } = htlc
  const secondsLeft = depositRefundOpensAt - now
  if (secondsLeft >= TIME_TO_COLLECT_THE_DEPOSIT) return null
  const figures = { secondsLeft, secondsNeeded: TIME_TO_COLLECT_THE_DEPOSIT, depositRefundOpensAt, refundNotBefore }
  return { code: HtlcWarning.ClaimRacesTheDeadline, figures }
}
