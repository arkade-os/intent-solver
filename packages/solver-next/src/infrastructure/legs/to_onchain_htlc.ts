import {
  DUST_SATS,
  OnchainRefund,
  RefundFeeKind,
  fundingFeeRate,
  isBumpDue,
} from '../../domain/contract/onchain_refund.js'
import { FUND_LEASE_TIME } from '../../domain/contract/onchain_htlc.js'
import {
  FundingBeingSigned,
  FundingSignedFirst,
  RefundSignedFirst,
  RefundUnaffordable,
} from '../../domain/shared/error.js'
import { Reason } from '../../domain/shared/reason.js'
import { Timestamp } from '../../domain/shared/time.js'
import { Observation, ObservedState, Reference } from '../../domain/swap/leg.js'
import type { Swap } from '../../domain/swap/swap.js'
import { Fill, Transfer, type ToLeg } from '../../ports/leg.js'
import {
  TxOutcome,
  type OperatorTerms,
  type PayoutChain,
  type PayoutHtlc,
  type PayoutHtlcs,
  type PayoutSends,
  type PayoutWallet,
  type SignedFunding,
} from '../../ports/onchain.js'
import { ToOnchainHtlcReader } from './to_onchain_htlc_reader.js'

const fundingReference = ({ txid, vout }: SignedFunding): Reference => Reference.of(`${txid}:${vout}`)

/** The words such a refund is already left to a person with. */
export const unaffordableRefund = (payoutSats: number, vsize: number): string =>
  RefundUnaffordable.words(payoutSats, vsize, DUST_SATS)

/** `ToOnchainHtlcReader` as a leg that acts: it funds the HTLC from our wallet, and refunds it once the refund has opened. */
export class ToOnchainHtlc implements ToLeg {
  private readonly reader: ToOnchainHtlcReader

  constructor(
    private readonly htlcs: PayoutHtlcs,
    private readonly chain: PayoutChain,
    private readonly wallet: PayoutWallet,
    private readonly sends: PayoutSends,
    operator: OperatorTerms,
  ) {
    this.reader = new ToOnchainHtlcReader(htlcs, chain, operator)
  }

  async observe(swap: Swap, now: Timestamp): Promise<Observation> {
    const htlc = await this.htlcs.htlc(swap.id)

    // The funding went out and the pass died before its outpoint was saved: the wallet knows the transaction.
    if (swap.isFilling && htlc.funding === null && htlc.isFundingSigned) {
      const signed = await this.sends.signedFunding(htlc.id)
      if (signed !== null && (await this.wallet.outcome(signed.txid)) !== TxOutcome.Unknown) {
        return Observation.locked({ reference: fundingReference(signed) })
      }
    }

    const unrecorded = !swap.hasFillStarted ? await this.unrecordedFunding(htlc) : null
    if (unrecorded !== null) {
      return Observation.locked({ reference: unrecorded })
    }

    const seen = await this.reader.observe(swap, now)
    const isRefundDue = swap.isRefunding && seen.state === ObservedState.Refundable
    // Until the client can take the deposit back a later pass may still find a claim, so the swap is kept alive.
    if (!isRefundDue || now.isBefore(Timestamp.ofUnixSeconds(htlc.depositRefundOpensAt))) {
      return seen
    }
    const isInMempool = htlc.isRefundSent && (await this.chain.refundOutcome(htlc)).outcome === TxOutcome.Mempool
    if (isInMempool) {
      return seen
    }
    const vsize = await this.wallet.refundVsize(htlc)
    return this.refundOf(htlc, vsize).canPayForItself
      ? seen
      : Observation.unusable(Reason.refundUnaffordable({ payoutSats: htlc.payoutSats, vsize }))
  }

  depositNeededUntil(swap: Swap): Promise<Timestamp> {
    return this.reader.depositNeededUntil(swap)
  }

  /** Only the funding on record is ever sent, so sending again cannot pay the HTLC twice. */
  async fill(swap: Swap, now: Timestamp): Promise<Fill> {
    const funding = await this.sends.signedFunding(swap.id)
    if (funding !== null) {
      if ((await this.wallet.outcome(funding.txid)) === TxOutcome.Unknown) {
        await this.wallet.broadcast(funding.tx)
      }
      return Fill.sent(fundingReference(funding))
    }

    // Saving lets one of two fundings be sent; the lease lets one of two passes sign at all.
    if (!(await this.sends.takeFundLease(swap.id, now, now.minus(FUND_LEASE_TIME)))) {
      throw new FundingBeingSigned(swap.id)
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
      throw new FundingSignedFirst(swap.id)
    }
    // Signing takes time a window can close in, so the pass that signs sends nothing.
    return Fill.prepared()
  }

  async hasUnrecordedFill(swap: Swap): Promise<boolean> {
    if (swap.hasFillStarted) {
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
  async refund(swap: Swap, now: Timestamp): Promise<Transfer> {
    const htlc = await this.htlcs.htlc(swap.id)
    const last = await this.sends.latestRefund(swap.id)
    const outcome = last === null ? TxOutcome.Unknown : (await this.chain.refundOutcome(htlc)).outcome
    if (outcome === TxOutcome.Confirmed) {
      return Transfer.notSent('our refund is confirmed')
    }
    const waiting = outcome === TxOutcome.Mempool ? last : null
    if (waiting !== null && !isBumpDue(Timestamp.ofUnixSeconds(waiting.sentAt), now)) {
      return Transfer.notSent('the refund in the mempool has not waited long enough to be outbid')
    }

    const estimate = await this.wallet.feeRate()
    // A refund no node ever saw sets no fee to outbid: an earlier one is what waits in the mempool.
    const isUnseen =
      waiting !== null && waiting.txid !== null && (await this.wallet.outcome(waiting.txid)) === TxOutcome.Unknown
    const lastFeeRate = waiting === null || isUnseen ? null : (waiting.feeRate ?? estimate)
    const vsize = await this.wallet.refundVsize(htlc)
    const fee = this.refundOf(htlc, vsize).fee(estimate, lastFeeRate, now)
    if (fee.kind === RefundFeeKind.Unaffordable && waiting === null) {
      throw new RefundUnaffordable(swap.id, htlc.payoutSats, vsize, DUST_SATS)
    }
    if (fee.kind !== RefundFeeKind.Pay) {
      return Transfer.notSent('no fee is worth paying yet')
    }

    const signed = await this.wallet.signRefund(htlc, fee.sats)
    const sent = { txid: signed.txid, feeRate: fee.feeRate, sentAt: now.toUnixSeconds() }
    if (!(await this.sends.saveRefund(swap.id, sent, last))) {
      throw new RefundSignedFirst(swap.id)
    }
    await this.wallet.broadcast(signed.tx)
    return Transfer.partial(Reference.of(signed.txid))
  }

  private refundOf(htlc: PayoutHtlc, vsize: number): OnchainRefund {
    return OnchainRefund.of({
      vsize,
      valueSats: htlc.payoutSats,
      depositRefundOpensAt: Timestamp.ofUnixSeconds(htlc.depositRefundOpensAt),
      depositBatchExpiresAt: Timestamp.ofUnixSecondsOrNull(htlc.depositBatchExpiresAt),
    })
  }
}
