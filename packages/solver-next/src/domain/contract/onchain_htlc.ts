import { Duration, Timestamp } from '../shared/time.js'
import { blocksToDuration } from './timing.js'

export const TIME_THE_CLIENT_NEEDS_TO_CLAIM = Duration.minutes(90)
/** The refund's timelock is judged by the median of past blocks, which runs about this far behind the clock. */
export const REFUND_TIMELOCK_LAG = Duration.minutes(90)
export const SPARE_AFTER_THE_REFUND_DELAY = blocksToDuration(2)
export const TIME_FOR_OUR_REFUND_TO_CONFIRM = Duration.hours(2)
export const TIME_TO_COLLECT_THE_DEPOSIT = Duration.minutes(90)
export const SHORTEST_TIME_LEFT_TO_FUND = Duration.minutes(90)
export const DEPOSIT_OUTLASTS_OUR_REFUND_BY = Duration.hours(4)
export const FUNDING_UNCONFIRMED_TOO_LONG = Duration.minutes(20)
/** What a funding that confirms late must still leave for our refund to confirm in. */
export const LEAST_TIME_FOR_OUR_REFUND_TO_CONFIRM = blocksToDuration(3)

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

export const timeTheClaimNeeds = (confirmations: number): Duration =>
  blocksToDuration(confirmations).plus(TIME_THE_CLIENT_NEEDS_TO_CLAIM)

export const refundOpensAsQuoted = (terms: RefundTerms): Timestamp => {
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
      return fundingConfirmedAt.plus(terms.refundDelay).plus(SPARE_AFTER_THE_REFUND_DELAY)
  }
}

/** The last moment a claim answering this swap could still need the deposit. */
export const depositNeededUntil = (terms: RefundTerms): Timestamp =>
  refundOpensAsQuoted(terms)
    .plus(REFUND_TIMELOCK_LAG)
    .plus(TIME_FOR_OUR_REFUND_TO_CONFIRM)
    .plus(TIME_TO_COLLECT_THE_DEPOSIT)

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
    .minus(TIME_TO_COLLECT_THE_DEPOSIT)
    .minus(refundDelay)
    .minus(LEAST_TIME_FOR_OUR_REFUND_TO_CONFIRM),
  noReturn: depositRefundOpensAt.minus(refundDelay),
})
