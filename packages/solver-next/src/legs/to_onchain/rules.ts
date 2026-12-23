import { Seconds, UnixSeconds } from '../../domain/shared/time.js'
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
  | { readonly kind: typeof RefundKind.Fixed; readonly refundNotBefore: UnixSeconds }
  | { readonly kind: typeof RefundKind.Delayed; readonly refundNotBefore: UnixSeconds; readonly refundDelay: Seconds }

// A delay of zero waits for nothing, so it is the fixed kind. A row's or a port's numbers enter here as they are.
export const refundTerms = (notBefore: number, delay: number | null): RefundTerms => {
  const refundNotBefore = notBefore as UnixSeconds
  return delay
    ? { kind: RefundKind.Delayed, refundNotBefore, refundDelay: delay as Seconds }
    : { kind: RefundKind.Fixed, refundNotBefore }
}

export const timeTheClaimNeeds = (confirmations: number): Seconds =>
  (confirmations * SECONDS_PER_BLOCK + TIME_THE_CLIENT_NEEDS_TO_CLAIM) as Seconds

export const refundOpensAsQuoted = (terms: RefundTerms): UnixSeconds => {
  switch (terms.kind) {
    case RefundKind.Fixed:
      return terms.refundNotBefore
    case RefundKind.Delayed:
      return UnixSeconds.after(terms.refundNotBefore, terms.refundDelay)
  }
}

export const refundOpensAt = (terms: RefundTerms, fundingConfirmedAt: UnixSeconds | null): UnixSeconds | null => {
  switch (terms.kind) {
    case RefundKind.Fixed:
      return UnixSeconds.after(terms.refundNotBefore, REFUND_TIMELOCK_LAG)
    case RefundKind.Delayed:
      if (fundingConfirmedAt === null) return null
      return UnixSeconds.after(fundingConfirmedAt, terms.refundDelay, SPARE_AFTER_THE_REFUND_DELAY)
  }
}

/** The last moment a claim answering this swap could still need the deposit. */
export const depositNeededUntil = (terms: RefundTerms): UnixSeconds =>
  UnixSeconds.after(
    refundOpensAsQuoted(terms),
    REFUND_TIMELOCK_LAG,
    TIME_FOR_OUR_REFUND_TO_CONFIRM,
    TIME_TO_COLLECT_THE_DEPOSIT,
  )

/**
 * For a funding still unconfirmed. `confirmBy`: the last confirmation that leaves our refund room to confirm
 * before the deposit must be collected. `noReturn`: past it our refund opens only after the client's does.
 */
export const lateFundingDeadlines = (
  refundDelay: Seconds,
  depositRefundOpensAt: UnixSeconds,
  depositBatchExpiresAt: UnixSeconds | null,
): { confirmBy: UnixSeconds; noReturn: UnixSeconds } => ({
  confirmBy: UnixSeconds.before(
    UnixSeconds.earliest(depositRefundOpensAt, depositBatchExpiresAt ?? depositRefundOpensAt),
    TIME_TO_COLLECT_THE_DEPOSIT,
    refundDelay,
    LEAST_TIME_FOR_OUR_REFUND_TO_CONFIRM,
  ),
  noReturn: UnixSeconds.before(depositRefundOpensAt, refundDelay),
})
