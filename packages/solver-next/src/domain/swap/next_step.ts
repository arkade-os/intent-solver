import type { ValueOf } from '../shared/brand.js'
import type { Duration, Timestamp } from '../shared/time.js'
import { LegState, ObservedState, type Observation, type Warning } from './leg.js'
import type { Swap } from './swap.js'
import { SwapState } from './swap_state.js'

export const StepKind = {
  Wait: 'wait',
  Fill: 'fill',
  Settle: 'settle',
  Refund: 'refund',
  Refuse: 'refuse',
  Stick: 'stick',
} as const

export type StepKind = ValueOf<typeof StepKind>

export const FillRefusal = {
  QuoteExpired: 'quote_expired',
  DepositNotLocked: 'deposit_not_locked',
  TooLittleTimeToSettle: 'settle_window_too_short',
  RefundOpensTooLate: 'refund_opens_too_late',
  RefundAloneOpensTooLate: 'refund_alone_opens_too_late',
  DepositTakenElsewhere: 'deposit_taken_elsewhere',
} as const

export type FillRefusal = ValueOf<typeof FillRefusal>

export const StickReason = {
  FillNeverSeen: 'the fill was started and never seen on its rail',
  ClaimedWithoutPreimage: 'the payout is claimed and no preimage is known',
} as const

export type Step =
  | { readonly kind: typeof StepKind.Wait; readonly warning?: Warning }
  | { readonly kind: typeof StepKind.Fill | typeof StepKind.Settle | typeof StepKind.Refund }
  | { readonly kind: typeof StepKind.Refuse | typeof StepKind.Stick; readonly reason: string }

/** What the rails showed on this pass. A fill goes by this, never by what an earlier pass recorded. */
export interface Observations {
  readonly from: Observation
  readonly to: Observation
}

/** How long the deposit must outlast each moment the fill depends on. */
export interface FillWindows {
  readonly timeToSettle: Duration
  readonly spareAfterRefundOpens: Duration
  readonly spareAfterRefundAlone: Duration
}

const WAIT: Step = { kind: StepKind.Wait }

export const warningOf = (seen: Observation): Warning | undefined => ('warning' in seen ? seen.warning : undefined)

export const waitingOn = (observed: Observations): Step => {
  const warning = warningOf(observed.to) ?? warningOf(observed.from)
  return warning === undefined ? WAIT : { kind: StepKind.Wait, warning }
}

/**
 * Once filled, the client can claim the `to` leg until our refund opens, and only then do we hold the preimage:
 * the deposit must still be ours to settle after that.
 */
export const whatStopsTheFill = (
  swap: Swap,
  deposit: Observation,
  payout: { readonly refundOpensAt: Timestamp; readonly refundAloneAfter?: Duration },
  now: Timestamp,
  windows: FillWindows,
): FillRefusal | null => {
  if (swap.quote.expiredAt(now)) return FillRefusal.QuoteExpired
  const lockedInFull = deposit.state === ObservedState.Locked && (deposit.units ?? 0n) >= swap.from.amount.units
  if (!lockedInFull || deposit.refundOpensAt === undefined) return FillRefusal.DepositNotLocked
  const depositRefundOpensAt = deposit.refundOpensAt
  const { refundAloneAfter } = payout
  if (depositRefundOpensAt.isBefore(now.plus(windows.timeToSettle))) return FillRefusal.TooLittleTimeToSettle
  if (depositRefundOpensAt.isBefore(payout.refundOpensAt.plus(windows.spareAfterRefundOpens))) {
    return FillRefusal.RefundOpensTooLate
  }
  const aloneOpensAt = refundAloneAfter === undefined ? undefined : now.plus(refundAloneAfter)
  if (aloneOpensAt !== undefined && depositRefundOpensAt.isBefore(aloneOpensAt.plus(windows.spareAfterRefundAlone))) {
    return FillRefusal.RefundAloneOpensTooLate
  }
  return null
}

/** The one decision, for every pair of rails. Record what the rails show first. */
export const nextStep = (swap: Swap, observed: Observations, now: Timestamp, windows: FillWindows): Step => {
  if (SwapState.isTerminal(swap.state)) return WAIT
  const { from, to } = swap
  const waiting = waitingOn(observed)
  const pastExpiry = to.refundOpensAt !== null && now.isAtOrAfter(to.refundOpensAt)

  // Order matters: getting paid comes before taking ours back.
  const depositIsOursToCollect =
    swap.preimage !== null && (from.state === LegState.Locked || from.state === LegState.Claiming)
  if (depositIsOursToCollect) return { kind: StepKind.Settle }
  // Only a stored swap can say this, and nothing here can ever collect for it.
  if (to.state === LegState.Claimed && swap.awaitsPreimage) {
    return { kind: StepKind.Stick, reason: StickReason.ClaimedWithoutPreimage }
  }
  const payoutStillOurs = to.state === LegState.Locked || to.state === LegState.Refunding
  if (payoutStillOurs && observed.to.state === ObservedState.Refundable) return { kind: StepKind.Refund }

  const payout = observed.to
  const stops =
    payout.state === ObservedState.Pending && payout.refundOpensAt !== undefined
      ? whatStopsTheFill(swap, observed.from, { ...payout, refundOpensAt: payout.refundOpensAt }, now, windows)
      : undefined
  if (to.state === LegState.Locking) {
    // Stuck, never refused: the first send may be out.
    if (payout.state === ObservedState.Pending && payout.mayResend && stops !== undefined) {
      return stops === null ? { kind: StepKind.Fill } : { kind: StepKind.Stick, reason: stops }
    }
    return pastExpiry ? { kind: StepKind.Stick, reason: StickReason.FillNeverSeen } : waiting
  }
  if (to.state === LegState.Pending && from.state === LegState.Locked) {
    if (stops === undefined) return waiting
    return stops === null ? { kind: StepKind.Fill } : { kind: StepKind.Refuse, reason: stops }
  }
  if (from.state === LegState.Pending && swap.quote.expiredAt(now))
    return { kind: StepKind.Refuse, reason: FillRefusal.QuoteExpired }
  return waiting
}
