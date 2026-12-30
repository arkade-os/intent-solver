import { Duration, Timestamp } from '../shared/time.js'
import type { BoardingExitDelay } from './onchain_boarding_delay.js'
import { blocksToDuration } from './timing.js'
import { assertUnreachable } from '../shared/unreachable.js'

// Shared with the client SDK by name and value.
export const CLIENT_CLAIM_TIME = Duration.minutes(90)
/** The refund's timelock is judged by the median of past blocks, which runs about this far behind the clock. */
export const MEDIAN_TIME_PAST_LAG = Duration.minutes(90)
// Today's value; no derivation on record.
export const CSV_MARGIN = blocksToDuration(2)
export const REFUND_CONFIRM_BUDGET = Duration.hours(2)
export const DEPOSIT_CLAIM_TIME = Duration.minutes(90)
// Today's value; no derivation on record.
export const MIN_FUNDING_WINDOW = Duration.minutes(90)
// Twice the client SDK's ordering margin; the client checks the same.
export const DEPOSIT_REFUND_MARGIN = Duration.hours(4)
export const MAX_UNCONFIRMED_FUNDING_TIME = Duration.minutes(20)
/** How long one pass keeps the right to sign the funding. Past it the pass is taken for dead and another signs. */
export const FUND_LEASE_TIME = Duration.minutes(10)
/** What a funding that confirms late must still leave for our refund to confirm in. */
export const MIN_REFUND_CONFIRM_TIME = blocksToDuration(3)

export const RefundKind = {
  Fixed: 'fixed',
  /** The refund also waits a delay counted from the funding's confirmation. */
  Delayed: 'delayed',
} as const

export type RefundTerms =
  | { readonly kind: typeof RefundKind.Fixed; readonly refundLocktime: Timestamp }
  | { readonly kind: typeof RefundKind.Delayed; readonly refundLocktime: Timestamp; readonly refundCsvDelay: Duration }

export const minClaimTime = (confirmations: number): Duration => blocksToDuration(confirmations).plus(CLIENT_CLAIM_TIME)

/** Our HTLC on Bitcoin, by the terms its refund opens under. */
export class OnchainHtlc {
  private constructor(readonly terms: RefundTerms) {}

  // A delay of zero waits for nothing, so it is the fixed kind.
  static of(refundLocktime: Timestamp, refundCsvDelay: Duration | null): OnchainHtlc {
    return new OnchainHtlc(
      refundCsvDelay === null || refundCsvDelay.equals(Duration.ZERO)
        ? { kind: RefundKind.Fixed, refundLocktime }
        : { kind: RefundKind.Delayed, refundLocktime, refundCsvDelay },
    )
  }

  quotedRefundOpensAt(): Timestamp {
    const { terms } = this
    switch (terms.kind) {
      case RefundKind.Fixed:
        return terms.refundLocktime
      case RefundKind.Delayed:
        return terms.refundLocktime.plus(terms.refundCsvDelay)
      default:
        return assertUnreachable(terms)
    }
  }

  refundOpensAt(fundingConfirmedAt: Timestamp | null): Timestamp | null {
    const { terms } = this
    switch (terms.kind) {
      case RefundKind.Fixed:
        return terms.refundLocktime.plus(MEDIAN_TIME_PAST_LAG)
      case RefundKind.Delayed:
        if (fundingConfirmedAt === null) {
          return null
        }
        return fundingConfirmedAt.plus(terms.refundCsvDelay).plus(CSV_MARGIN)
      default:
        return assertUnreachable(terms)
    }
  }

  /** The operator cosigns the spends of an HTLC whose refund waits a delay, so that delay must be one it still accepts. */
  meetsBoardingExitDelay(asked: BoardingExitDelay): boolean {
    const { terms } = this
    switch (terms.kind) {
      case RefundKind.Fixed:
        return true
      case RefundKind.Delayed:
        return asked.isMetBy(terms.refundCsvDelay)
      default:
        return assertUnreachable(terms)
    }
  }

  /** The last moment a claim answering this swap could still need the deposit. */
  depositNeededUntil(): Timestamp {
    return this.quotedRefundOpensAt().plus(MEDIAN_TIME_PAST_LAG).plus(REFUND_CONFIRM_BUDGET).plus(DEPOSIT_CLAIM_TIME)
  }
}

/**
 * For a funding still unconfirmed. `confirmBy`: the last confirmation that leaves our refund room to confirm
 * before the deposit must be collected. `noReturn`: past it our refund opens only after the client's does.
 */
export const lateFundingDeadlines = (
  refundCsvDelay: Duration,
  depositRefundOpensAt: Timestamp,
  depositBatchExpiresAt: Timestamp | null,
): { confirmBy: Timestamp; noReturn: Timestamp } => ({
  confirmBy: Timestamp.earliest(depositRefundOpensAt, depositBatchExpiresAt ?? depositRefundOpensAt)
    .minus(DEPOSIT_CLAIM_TIME)
    .minus(refundCsvDelay)
    .minus(MIN_REFUND_CONFIRM_TIME),
  noReturn: depositRefundOpensAt.minus(refundCsvDelay),
})
