import type { ValueOf } from '../domain/shared/brand.js'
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

export interface HtlcSpend {
  /** What the spend revealed where a preimage goes. It is not checked against the hash. */
  readonly preimage: Uint8Array | null
  /** A refund anyone may send and that pays us. */
  readonly refundToUs?: { readonly txid: string; readonly confirmed: boolean }
  /** The same refund, paid offchain to this script through a batch: a person has to recover it. */
  readonly refundedOffchain?: { readonly pkScript: string }
}

export interface PayoutChain {
  readonly canCosignRefund?: boolean
  outputsAt(htlc: PayoutHtlc): Promise<readonly (Outpoint & { readonly valueSats: number })[]>
  /** Null while the funded output is unspent. */
  spendOf(htlc: PayoutHtlc): Promise<HtlcSpend | null>
  fundingOutcome(htlc: PayoutHtlc): Promise<TxOutcome>
  /** The furthest any refund of ours got. */
  refundOutcome(htlc: PayoutHtlc): Promise<{ readonly outcome: TxOutcome; readonly txid: string | null }>
}
