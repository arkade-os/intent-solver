import type { BoardingExitDelay } from '../domain/contract/onchain_boarding_delay.js'
import type { ValueOf } from '../domain/shared/brand.js'
import type { Timestamp } from '../domain/shared/time.js'
import type { Outpoint } from './arkade.js'

export const TxOutcome = {
  Unknown: 'unknown',
  Mempool: 'mempool',
  Confirmed: 'confirmed',
} as const

export type TxOutcome = ValueOf<typeof TxOutcome>

/** The HTLC our payout is locked under on Bitcoin, as it was quoted, and what is on record about its funding. */
export interface PayoutHtlc {
  readonly id: string
  readonly payoutSats: number
  /** Unix seconds. The client claims before it; our refund is not valid before it. */
  readonly refundLocktime: number
  /** Seconds our refund also waits after the funding confirms. Null where `refundLocktime` alone decides. */
  readonly refundCsvDelay: number | null
  readonly minConfirmations: number
  /** Null until a funding is on record. `vout` can be missing on a funding recorded by its transaction alone. */
  readonly funding: { readonly txid: string; readonly vout: number | null } | null
  /** A signed funding is on record: it is sent again as it is, never signed anew. */
  readonly isFundingSigned: boolean
  /** When a pass last took the right to sign the funding. Null when none holds it. */
  readonly fundingStartedAt: number | null
  /** When the funding was first seen confirmed. Kept only where `refundCsvDelay` counts from it. */
  readonly fundingConfirmedAt: number | null
  readonly isRefundSent: boolean
  /** Unix seconds: when the client can take the deposit back. */
  readonly depositRefundOpensAt: number
  /** Unix seconds: the earliest batch expiry of the deposit we adopted. Null when none is known or none applies. */
  readonly depositBatchExpiresAt: number | null
}

export interface PayoutHtlcs {
  htlc(swapId: string): Promise<PayoutHtlc>
}

/** What the operator asks today, which can be more than it asked when a swap was quoted. */
export interface OperatorTerms {
  boardingExitDelay(): Promise<BoardingExitDelay>
}

export interface HtlcSpend {
  /** What the spend revealed where a preimage goes. It is not checked against the hash. */
  readonly preimage: Uint8Array | null
  /** A refund anyone may send and that pays us. */
  readonly refundToUs?: { readonly txid: string; readonly confirmed: boolean }
  /** The same refund, paid offchain to this script through a batch: a person has to recover it. */
  readonly refundedOffchain?: { readonly pkScript: string }
}

export interface PayoutChain {
  outputsAt(htlc: PayoutHtlc): Promise<readonly (Outpoint & { readonly valueSats: number })[]>
  /** Null while the funded output is unspent. */
  spendOf(htlc: PayoutHtlc): Promise<HtlcSpend | null>
  fundingOutcome(htlc: PayoutHtlc): Promise<TxOutcome>
  /** The furthest any refund of ours got. */
  refundOutcome(htlc: PayoutHtlc): Promise<{ readonly outcome: TxOutcome; readonly txid: string | null }>
}

/** A funding as it was signed. It is sent again as it is, never signed anew. */
export interface SignedFunding {
  readonly tx: string
  readonly txid: string
  readonly vout: number
}

export interface SignedRefund {
  readonly tx: string
  readonly txid: string
}

/** The newest refund of ours on record. A later one outbids it and does not revoke it. */
export interface RefundSent {
  /** Null when only the refunds before it are still on record. */
  readonly txid: string | null
  /** Sats per vbyte. Null on a refund sent before its fee rate was kept. */
  readonly feeRate: number | null
  /** Unix seconds. */
  readonly sentAt: number
}

export type SignedRefundSent = RefundSent & { readonly txid: string; readonly feeRate: number }

/** What is on record about sending the funding and our refund. Each is saved before it is sent. */
export interface PayoutSends {
  /** The right to sign a funding, in one write. False while another pass has held it since after `staleBefore`. */
  takeFundLease(swapId: string, at: Timestamp, staleBefore: Timestamp): Promise<boolean>
  /** Given back when nothing was signed, so the next pass need not wait. */
  releaseFundLease(swapId: string): Promise<void>
  signedFunding(swapId: string): Promise<SignedFunding | null>
  /** False when another funding is on record or the swap is no longer being funded: this one must not be sent. */
  saveSignedFunding(swapId: string, funding: SignedFunding): Promise<boolean>
  latestRefund(swapId: string): Promise<RefundSent | null>
  /** False when `replaced` is no longer the latest on record: this one must not be sent. */
  saveRefund(swapId: string, refund: SignedRefundSent, replaced: RefundSent | null): Promise<boolean>
}

/** The wallet the payout is funded from and refunded to. */
export interface PayoutWallet {
  /** Sats per vbyte, as estimated now. */
  feeRate(): Promise<number>
  signFunding(htlc: PayoutHtlc, feeRate: number): Promise<SignedFunding>
  refundVsize(htlc: PayoutHtlc): Promise<number>
  /** Our refund of the funded output, paying `feeSats` out of it. */
  signRefund(htlc: PayoutHtlc, feeSats: number): Promise<SignedRefund>
  outcome(txid: string): Promise<TxOutcome>
  broadcast(tx: string): Promise<void>
}
