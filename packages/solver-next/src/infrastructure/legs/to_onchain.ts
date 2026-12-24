import {
  DUST_SATS,
  OnchainRefund,
  RefundFeeKind,
  fundingFeeRate,
  isBumpDue,
} from '../../domain/contract/onchain_refund.js'
import { FUND_LEASE_TIME } from '../../domain/contract/onchain_htlc.js'
import { RuleViolated, StaleSwap } from '../../domain/shared/error.js'
import { Timestamp } from '../../domain/shared/time.js'
import { LegState, Observation, ObservedState, Reference } from '../../domain/swap/leg.js'
import type { Swap } from '../../domain/swap/swap.js'
import type { ToLeg } from '../../ports/leg.js'
import {
  TxOutcome,
  type PayoutChain,
  type PayoutHtlc,
  type PayoutHtlcs,
  type PayoutSends,
  type PayoutWallet,
  type RefundSent,
  type SignedFunding,
} from '../../ports/onchain.js'
import { ToOnchainReader } from './to_onchain_reader.js'

const fundingReference = ({ txid, vout }: SignedFunding): Reference => Reference.of(`${txid}:${vout}`)

const timeOrNull = (seconds: number | null): Timestamp | null =>
  seconds === null ? null : Timestamp.ofUnixSeconds(seconds)

/** The words such a refund is already left to a person with. */
export const unaffordableRefund = (payoutSats: number, vsize: number): string =>
  `a ${payoutSats} sat HTLC cannot pay for its own ${vsize} vB refund and still clear the ${DUST_SATS} sat dust limit`

/** `ToOnchainReader` as a leg that acts: it funds the HTLC from our wallet, and refunds it once the refund has opened. */
export class ToOnchain implements ToLeg {
  private readonly reader: ToOnchainReader

  constructor(
    private readonly htlcs: PayoutHtlcs,
    private readonly chain: PayoutChain,
    private readonly wallet: PayoutWallet,
    private readonly sends: PayoutSends,
  ) {
    this.reader = new ToOnchainReader(htlcs, chain)
  }

  async observe(swap: Swap, now: Timestamp): Promise<Observation> {
    const htlc = await this.htlcs.htlc(swap.id)
    const sent = swap.to.state === LegState.Locking ? await this.observeSentFunding(htlc) : null
    if (sent !== null) {
      return sent
    }
    const unrecorded = swap.to.state === LegState.Pending ? await this.unrecordedFunding(htlc) : null
    if (unrecorded !== null) {
      return Observation.locked({ reference: unrecorded })
    }
    const seen = await this.reader.observe(swap, now)
    const isRefundDue = swap.to.state === LegState.Refunding && seen.state === ObservedState.Refundable
    return isRefundDue ? this.observeRefundDue(htlc, seen, now) : seen
  }

  depositNeededUntil(swap: Swap): Promise<Timestamp> {
    return this.reader.depositNeededUntil(swap)
  }

  // The funding went out and the pass died before its outpoint was saved: the wallet knows the transaction.
  private async observeSentFunding(htlc: PayoutHtlc): Promise<Observation | null> {
    const signed = htlc.funding === null && htlc.isFundingSigned ? await this.sends.signedFunding(htlc.id) : null
    if (signed === null || (await this.wallet.outcome(signed.txid)) === TxOutcome.Unknown) {
      return null
    }
    return Observation.locked({ reference: fundingReference(signed) })
  }

  // Until the client can take the deposit back a later pass may still find a claim, so the swap is kept alive.
  private async observeRefundDue(htlc: PayoutHtlc, seen: Observation, now: Timestamp): Promise<Observation> {
    if (now.isBefore(Timestamp.ofUnixSeconds(htlc.depositRefundOpensAt))) {
      return seen
    }
    const isInMempool = htlc.isRefundSent && (await this.chain.refundOutcome(htlc)).outcome === TxOutcome.Mempool
    if (isInMempool) {
      return seen
    }
    const vsize = await this.wallet.refundVsize(htlc)
    return this.refundOf(htlc, vsize).canPayForItself
      ? seen
      : Observation.unusable(unaffordableRefund(htlc.payoutSats, vsize))
  }

  /**
   * Signs the funding and saves it, unless one is on record. Signing takes time a window can close in, so the
   * pass that signs sends nothing. Saving lets one of two be sent; the lease lets one of two passes sign at all.
   */
  async prepareFill(swap: Swap, now: Timestamp): Promise<boolean> {
    if ((await this.sends.signedFunding(swap.id)) !== null) {
      return false
    }
    if (!(await this.sends.takeFundLease(swap.id, now, now.minus(FUND_LEASE_TIME)))) {
      throw new StaleSwap(`swap ${swap.id}: another pass is signing its funding`)
    }
    let signed: SignedFunding
    try {
      const htlc = await this.htlcs.htlc(swap.id)
      signed = await this.wallet.signFunding(htlc, fundingFeeRate(await this.wallet.feeRate()))
    } catch (error) {
      await this.sends.releaseFundLease(swap.id)
      throw error
    }
    if (!(await this.sends.saveSignedFunding(swap.id, signed))) {
      throw new StaleSwap(`swap ${swap.id}: another funding was signed first, so this one is not sent`)
    }
    return true
  }

  /** Only the funding on record is ever sent, so sending again cannot pay the HTLC twice. */
  async fill(swap: Swap): Promise<Reference> {
    const funding = await this.sends.signedFunding(swap.id)
    if (funding === null) {
      throw new RuleViolated(`swap ${swap.id}: no signed funding is on record to send`)
    }
    if ((await this.wallet.outcome(funding.txid)) === TxOutcome.Unknown) {
      await this.wallet.broadcast(funding.tx)
    }
    return fundingReference(funding)
  }

  async hasUnrecordedFill(swap: Swap): Promise<boolean> {
    if (swap.to.state !== LegState.Pending) {
      return false
    }
    return (await this.unrecordedFunding(await this.htlcs.htlc(swap.id))) !== null
  }

  // A row can lose the record of a funding that is out. The address is public, so the payout found there
  // may be a stranger's: the client can claim it all the same, so nothing is funded or handed back over it.
  private async unrecordedFunding(htlc: PayoutHtlc): Promise<Reference | null> {
    const found = (await this.chain.outputsAt(htlc)).find((output) => output.valueSats === htlc.payoutSats)
    return found === undefined ? null : Reference.of(`${found.txid}:${found.vout}`)
  }

  /** Sends our refund, or one that outbids the refund the mempool holds once that has waited long enough. */
  async refund(swap: Swap, now: Timestamp): Promise<Reference | null> {
    const htlc = await this.htlcs.htlc(swap.id)
    const last = await this.sends.latestRefund(swap.id)
    const outcome = last === null ? TxOutcome.Unknown : (await this.chain.refundOutcome(htlc)).outcome
    if (outcome === TxOutcome.Confirmed) {
      return null
    }
    const waiting = outcome === TxOutcome.Mempool ? last : null
    if (waiting !== null && !isBumpDue(Timestamp.ofUnixSeconds(waiting.sentAt), now)) {
      return null
    }
    const estimate = await this.wallet.feeRate()
    const lastFeeRate = waiting === null ? null : await this.feeRateToOutbid(waiting, estimate)
    const vsize = await this.wallet.refundVsize(htlc)
    const fee = this.refundOf(htlc, vsize).fee(estimate, lastFeeRate, now)
    if (fee.kind === RefundFeeKind.Pay) {
      return this.sendRefund(htlc, fee, now)
    }
    if (fee.kind === RefundFeeKind.Unaffordable && waiting === null) {
      throw new RuleViolated(`swap ${swap.id}: ${unaffordableRefund(htlc.payoutSats, vsize)}`)
    }
    return null
  }

  private async sendRefund(
    htlc: PayoutHtlc,
    fee: { readonly sats: number; readonly feeRate: number },
    now: Timestamp,
  ): Promise<Reference> {
    const signed = await this.wallet.signRefund(htlc, fee.sats)
    await this.sends.saveRefund(htlc.id, { txid: signed.txid, feeRate: fee.feeRate, sentAt: now.toUnixSeconds() })
    await this.wallet.broadcast(signed.tx)
    return Reference.of(signed.txid)
  }

  // A refund no node ever saw sets no fee to outbid: an earlier one is what waits in the mempool.
  private async feeRateToOutbid(last: RefundSent, estimate: number): Promise<number | null> {
    const isUnseen = last.txid !== null && (await this.wallet.outcome(last.txid)) === TxOutcome.Unknown
    return isUnseen ? null : (last.feeRate ?? estimate)
  }

  private refundOf(htlc: PayoutHtlc, vsize: number): OnchainRefund {
    return OnchainRefund.of({
      vsize,
      valueSats: htlc.payoutSats,
      depositRefundOpensAt: Timestamp.ofUnixSeconds(htlc.depositRefundOpensAt),
      depositBatchExpiresAt: timeOrNull(htlc.depositBatchExpiresAt),
    })
  }
}
