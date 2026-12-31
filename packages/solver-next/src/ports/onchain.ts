import type { BoardingExitDelay } from '../domain/contract/onchain_boarding_delay.js'
import type { ValueOf } from '../domain/shared/brand.js'
import type { FeeRate } from '../domain/shared/fee_rate.js'
import type { SwapId } from '../domain/shared/ids.js'
import type { OutputScript } from '../domain/shared/output_script.js'
import type { Duration, Timestamp } from '../domain/shared/time.js'
import type { Txid } from '../domain/shared/txid.js'
import type { Outpoint } from './arkade.js'

export const TxOutcome = {
  Unknown: 'unknown',
  Mempool: 'mempool',
  Confirmed: 'confirmed',
} as const

export type TxOutcome = ValueOf<typeof TxOutcome>

/** The HTLC our payout is locked under on Bitcoin, as it was quoted, and what is on record about its funding. */
export interface PayoutHtlc {
  readonly id: SwapId
  readonly payoutSats: number
  /** The client claims before it; our refund is not valid before it. */
  readonly refundLocktime: Timestamp
  /** How long our refund also waits after the funding confirms. Null where `refundLocktime` alone decides. */
  readonly refundCsvDelay: Duration | null
  readonly minConfirmations: number
  /** Null until a funding is on record. `vout` can be missing on a funding recorded by its transaction alone. */
  readonly funding: { readonly txid: Txid; readonly vout: number | null } | null
  /** A signed funding is on record: it is sent again as it is, never signed anew. */
  readonly isFundingSigned: boolean
  /** When a pass last took the right to sign the funding. Null when none holds it. */
  readonly fundingStartedAt: Timestamp | null
  /** When the funding was first seen confirmed. Kept only where `refundCsvDelay` counts from it. */
  readonly fundingConfirmedAt: Timestamp | null
  readonly isRefundSent: boolean
  /** When the client can take the deposit back. */
  readonly depositRefundOpensAt: Timestamp
  /** The earliest batch expiry of the deposit we adopted. Null when none is known or none applies. */
  readonly depositBatchExpiresAt: Timestamp | null
}

export interface PayoutHtlcs {
  htlc(swapId: SwapId): Promise<PayoutHtlc>
}

/** What the operator asks today, which can be more than it asked when a swap was quoted. */
export interface OperatorTerms {
  boardingExitDelay(): Promise<BoardingExitDelay>
}

export interface HtlcSpend {
  /** What the spend revealed where a preimage goes. It is not checked against the hash. */
  readonly preimage: Uint8Array | null
  /** A refund anyone may send and that pays us. */
  readonly refundToUs?: { readonly txid: Txid; readonly confirmed: boolean }
  /** The same refund, paid offchain to this script through a batch: a person has to recover it. */
  readonly refundedOffchain?: { readonly outputScript: OutputScript }
}

export interface PayoutChain {
  outputsAt(htlc: PayoutHtlc): Promise<readonly (Outpoint & { readonly valueSats: number })[]>
  /** Null while the funded output is unspent. */
  spendOf(htlc: PayoutHtlc): Promise<HtlcSpend | null>
  fundingOutcome(htlc: PayoutHtlc): Promise<TxOutcome>
  /** The furthest any refund of ours got. */
  refundOutcome(htlc: PayoutHtlc): Promise<{ readonly outcome: TxOutcome; readonly txid: Txid | null }>
}

/** A funding as it was signed. It is sent again as it is, never signed anew. */
export interface SignedFunding {
  readonly tx: string
  readonly txid: Txid
  readonly vout: number
}

export interface SignedRefund {
  readonly tx: string
  readonly txid: Txid
}

/** The newest refund of ours on record. A later one outbids it and does not revoke it. */
export interface RefundSent {
  /** Null when only the refunds before it are still on record. */
  readonly txid: Txid | null
  /** Null on a refund sent before its fee rate was kept. */
  readonly feeRate: FeeRate | null
  readonly sentAt: Timestamp
}

export type SignedRefundSent = RefundSent & { readonly txid: Txid; readonly feeRate: FeeRate }

/** What is on record about sending the funding and our refund. Each is saved before it is sent. */
export interface PayoutSends {
  /** The right to sign a funding, in one write. False while another pass has held it since after `staleBefore`. */
  takeFundLease(swapId: SwapId, at: Timestamp, staleBefore: Timestamp): Promise<boolean>
  /** Given back when nothing was signed, so the next pass need not wait. */
  releaseFundLease(swapId: SwapId): Promise<void>
  signedFunding(swapId: SwapId): Promise<SignedFunding | null>
  /** False when another funding is on record or the swap is no longer being funded: this one must not be sent. */
  saveSignedFunding(swapId: SwapId, funding: SignedFunding): Promise<boolean>
  latestRefund(swapId: SwapId): Promise<RefundSent | null>
  /** False when `replaced` is no longer the latest on record: this one must not be sent. */
  saveRefund(swapId: SwapId, refund: SignedRefundSent, replaced: RefundSent | null): Promise<boolean>
}

export interface PayoutWallet {
  /** As estimated now. */
  feeRate(): Promise<FeeRate>
  signFunding(htlc: PayoutHtlc, feeRate: FeeRate): Promise<SignedFunding>
  refundVsize(htlc: PayoutHtlc): Promise<number>
  /** Our refund of the funded output, paying `feeSats` out of it. */
  signRefund(htlc: PayoutHtlc, feeSats: number): Promise<SignedRefund>
  outcome(txid: Txid): Promise<TxOutcome>
  broadcast(tx: string): Promise<void>
}
