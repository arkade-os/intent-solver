import { Seconds } from '../../domain/shared/time.js'
import { SECONDS_PER_BLOCK } from '../shared/timing.js'

const MINUTE = 60
const HOUR = 60 * MINUTE

export const TIME_THE_CLIENT_NEEDS_TO_CLAIM = Seconds.of(90 * MINUTE)
/** The refund's timelock is judged by the median of past blocks, which runs about this far behind the clock. */
export const REFUND_TIMELOCK_LAG = Seconds.of(90 * MINUTE)
export const SPARE_AFTER_THE_REFUND_DELAY = Seconds.of(2 * SECONDS_PER_BLOCK)
export const TIME_FOR_OUR_REFUND_TO_CONFIRM = Seconds.of(2 * HOUR)
export const TIME_TO_COLLECT_THE_DEPOSIT = Seconds.of(90 * MINUTE)
export const SHORTEST_TIME_LEFT_TO_FUND = Seconds.of(90 * MINUTE)
export const DEPOSIT_OUTLASTS_OUR_REFUND_BY = Seconds.of(4 * HOUR)
export const FUNDING_UNCONFIRMED_TOO_LONG = Seconds.of(20 * MINUTE)
/** What a funding that confirms late must still leave for our refund to confirm in. */
export const LEAST_TIME_FOR_OUR_REFUND_TO_CONFIRM = Seconds.of(3 * SECONDS_PER_BLOCK)

export const RefundKind = {
  Fixed: 'fixed',
  /** The refund also waits a delay counted from the funding's confirmation. */
  Delayed: 'delayed',
} as const

export type RefundTerms =
  | { readonly kind: typeof RefundKind.Fixed; readonly refundNotBefore: number }
  | { readonly kind: typeof RefundKind.Delayed; readonly refundNotBefore: number; readonly refundDelay: number }

// A delay of zero waits for nothing, so it is the fixed kind.
export const refundTerms = (refundNotBefore: number, refundDelay: number | null): RefundTerms =>
  refundDelay ? { kind: RefundKind.Delayed, refundNotBefore, refundDelay } : { kind: RefundKind.Fixed, refundNotBefore }

/** How long before `refundNotBefore` a funding must go out for the client to see it confirmed and still claim. */
export const timeTheClaimNeeds = (confirmations: number): number =>
  confirmations * SECONDS_PER_BLOCK + TIME_THE_CLIENT_NEEDS_TO_CLAIM

/** When our refund opens for a funding that confirmed in time. The quote was sized on it. */
export const refundOpensAsQuoted = (terms: RefundTerms): number => {
  switch (terms.kind) {
    case RefundKind.Fixed:
      return terms.refundNotBefore
    case RefundKind.Delayed:
      return terms.refundNotBefore + terms.refundDelay
  }
}

/** When our refund can be sent. Null where it counts from a confirmation nobody has seen yet. */
export const refundOpensAt = (terms: RefundTerms, fundingConfirmedAt: number | null): number | null => {
  switch (terms.kind) {
    case RefundKind.Fixed:
      return terms.refundNotBefore + REFUND_TIMELOCK_LAG
    case RefundKind.Delayed:
      if (fundingConfirmedAt === null) return null
      return fundingConfirmedAt + terms.refundDelay + SPARE_AFTER_THE_REFUND_DELAY
  }
}

/** The last moment a claim answering this swap could still need the deposit. */
export const depositNeededUntil = (terms: RefundTerms): number =>
  refundOpensAsQuoted(terms) + REFUND_TIMELOCK_LAG + TIME_FOR_OUR_REFUND_TO_CONFIRM + TIME_TO_COLLECT_THE_DEPOSIT

/**
 * For a funding still unconfirmed. `confirmBy`: the last confirmation that leaves our refund room to confirm
 * before the deposit must be collected. `noReturn`: past it our refund opens only after the client's does.
 */
export const lateFundingDeadlines = (
  refundDelay: number,
  depositRefundOpensAt: number,
  depositBatchExpiresAt: number | null,
): { confirmBy: number; noReturn: number } => ({
  confirmBy:
    Math.min(depositRefundOpensAt, depositBatchExpiresAt ?? depositRefundOpensAt) -
    TIME_TO_COLLECT_THE_DEPOSIT -
    refundDelay -
    LEAST_TIME_FOR_OUR_REFUND_TO_CONFIRM,
  noReturn: depositRefundOpensAt - refundDelay,
})
