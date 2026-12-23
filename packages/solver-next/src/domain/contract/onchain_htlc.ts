import { Duration, Timestamp } from '../shared/time.js'
import { blocksToDuration } from './timing.js'

export const CLIENT_CLAIM_TIME = Duration.minutes(90)
/** The refund's timelock is judged by the median of past blocks, which runs about this far behind the clock. */
export const REFUND_TIMELOCK_LAG = Duration.minutes(90)
export const REFUND_DELAY_MARGIN = blocksToDuration(2)
export const REFUND_CONFIRM_BUDGET = Duration.hours(2)
export const DEPOSIT_CLAIM_TIME = Duration.minutes(90)
export const MIN_FUNDING_WINDOW = Duration.minutes(90)
export const DEPOSIT_REFUND_MARGIN = Duration.hours(4)
export const MAX_UNCONFIRMED_FUNDING_TIME = Duration.minutes(20)
/** What a funding that confirms late must still leave for our refund to confirm in. */
export const MIN_REFUND_CONFIRM_TIME = blocksToDuration(3)

export const RefundKind = {
  Fixed: 'fixed',
  /** The refund also waits a delay counted from the funding's confirmation. */
  Delayed: 'delayed',
} as const

export type RefundTerms =
  | { readonly kind: typeof RefundKind.Fixed; readonly refundNotBefore: Timestamp }
  | { readonly kind: typeof RefundKind.Delayed; readonly refundNotBefore: Timestamp; readonly refundDelay: Duration }

// A delay of zero waits for nothing, so it is the fixed kind. A row's or a port's numbers enter here as they are.
export const refundTerms = (notBefore: number, delay: number | null): RefundTerms => {
  const refundNotBefore = Timestamp.unchecked(notBefore)
  return delay
    ? { kind: RefundKind.Delayed, refundNotBefore, refundDelay: Duration.unchecked(delay) }
    : { kind: RefundKind.Fixed, refundNotBefore }
}

export const minClaimTime = (confirmations: number): Duration => blocksToDuration(confirmations).plus(CLIENT_CLAIM_TIME)

export const quotedRefundOpensAt = (terms: RefundTerms): Timestamp => {
  switch (terms.kind) {
    case RefundKind.Fixed:
      return terms.refundNotBefore
    case RefundKind.Delayed:
      return terms.refundNotBefore.plus(terms.refundDelay)
  }
}

export const refundOpensAt = (terms: RefundTerms, fundingConfirmedAt: Timestamp | null): Timestamp | null => {
  switch (terms.kind) {
    case RefundKind.Fixed:
      return terms.refundNotBefore.plus(REFUND_TIMELOCK_LAG)
    case RefundKind.Delayed:
      if (fundingConfirmedAt === null) return null
      return fundingConfirmedAt.plus(terms.refundDelay).plus(REFUND_DELAY_MARGIN)
  }
}

/** The last moment a claim answering this swap could still need the deposit. */
export const depositNeededUntil = (terms: RefundTerms): Timestamp =>
  quotedRefundOpensAt(terms).plus(REFUND_TIMELOCK_LAG).plus(REFUND_CONFIRM_BUDGET).plus(DEPOSIT_CLAIM_TIME)

/**
 * For a funding still unconfirmed. `confirmBy`: the last confirmation that leaves our refund room to confirm
 * before the deposit must be collected. `noReturn`: past it our refund opens only after the client's does.
 */
export const lateFundingDeadlines = (
  refundDelay: Duration,
  depositRefundOpensAt: Timestamp,
  depositBatchExpiresAt: Timestamp | null,
): { confirmBy: Timestamp; noReturn: Timestamp } => ({
  confirmBy: Timestamp.earliest(depositRefundOpensAt, depositBatchExpiresAt ?? depositRefundOpensAt)
    .minus(DEPOSIT_CLAIM_TIME)
    .minus(refundDelay)
    .minus(MIN_REFUND_CONFIRM_TIME),
  noReturn: depositRefundOpensAt.minus(refundDelay),
})
